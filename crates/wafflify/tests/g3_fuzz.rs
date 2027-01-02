//! G3 fuzzing (S4 §7): arbitrary bytes, hostile inputs, and `wasm-mutate` structural mutations
//! across the full `analyze`, `transform`, and `process` pipeline.
//!
//! In default CI runs, this test suite exercises a fast, deterministic fixed-seed corpus covering:
//! - truly arbitrary random byte payloads (`0..=4096` bytes), Wasm-header-prefixed random payloads,
//!   truncated prefixes, and single-/multi-byte mutations of rich fork-closure seeds;
//! - `wasm-mutate` mutations (`preserve_semantics(false)` and `preserve_semantics(true)`) of rich
//!   fork-closure seeds (`try_table`, `call_indirect`, multi-value, SIMD `v128`, loops, globals,
//!   nested blocks) and a runnable Wasmtime seed whose semantics-preserving mutations must still
//!   round-trip identically on both resume paths.
//!
//! Environment variables configure bounded long runs:
//! - `WAFFLIFY_G3_SEED`: decimal or `0x`-prefixed hexadecimal seed;
//! - `WAFFLIFY_G3_ARBITRARY_CASES`: random/hostile input count;
//! - `WAFFLIFY_G3_MUTATE_CASES`: `wasm-mutate` mutation budget per target;
//! - `WAFFLIFY_G3_MUTATE_INPUTS`: comma-separated `.wasm` file paths (e.g. `dash.wasm`,
//!   `python.wasm`) to mutate and verify through `analyze`, `transform`, and `process`;
//! - `WAFFLIFY_G3_MUTATE_FUEL`: per-mutation fuel cap for `WasmMutate` (default `1000`);
//! - `WAFFLIFY_G3_MUTATE_MAX_SECS`: optional per-input wall-clock cap in seconds.

mod common;
mod oracle;

use common::{PASS_ROOT, SUSPEND};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;
use std::time::{Duration, Instant};
use wafflify::admit::Side;
use wafflify::interrupt::{self, InterruptOptions, Policy, Profile};
use wafflify::runtime::Levers;
use wafflify::{
    AnalyzeOptions, INLINING_MAX_BODY_BYTES, OUTLINE_ABOVE, ProcessError, ProcessOptions,
    SPLIT_COPIES_ABOVE, TransformError, TransformOptions, analyze, process, transform,
};
use wasm_mutate::WasmMutate;
use wasmparser::{Validator, WasmFeatures};

const DEFAULT_SEED: u64 = 0x63_f00d_cafe;
const DEFAULT_ARBITRARY_CASES: u64 = 2_000;
const DEFAULT_MUTATE_CASES: u64 = 96;
const DEFAULT_MUTATE_FUEL: u64 = 1_000;
const MAX_ARBITRARY_LEN: usize = 4096;
const WASM_HEADER: [u8; 8] = [0x00, b'a', b's', b'm', 0x01, 0x00, 0x00, 0x00];
const INTERESTING_BYTES: [u8; 6] = [0x00, 0x01, 0x0b, 0x7f, 0x80, 0xff];

const SEED_VAR: &str = "WAFFLIFY_G3_SEED";
const ARBITRARY_CASES_VAR: &str = "WAFFLIFY_G3_ARBITRARY_CASES";
const MUTATE_CASES_VAR: &str = "WAFFLIFY_G3_MUTATE_CASES";
const MUTATE_INPUTS_VAR: &str = "WAFFLIFY_G3_MUTATE_INPUTS";
const MUTATE_FUEL_VAR: &str = "WAFFLIFY_G3_MUTATE_FUEL";
const MUTATE_MAX_SECS_VAR: &str = "WAFFLIFY_G3_MUTATE_MAX_SECS";

/// xorshift64* PRNG for deterministic reproducible fuzz inputs.
struct Random(u64);

impl Random {
    fn new(seed: u64) -> Self {
        Random(seed | 1)
    }

    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }

    fn range(&mut self, upper: usize) -> usize {
        if upper == 0 {
            return 0;
        }
        (self.next() % upper as u64) as usize
    }

    fn fill(&mut self, out: &mut [u8]) {
        for chunk in out.chunks_mut(8) {
            let word = self.next().to_le_bytes();
            chunk.copy_from_slice(&word[..chunk.len()]);
        }
    }
}

fn parse_u64(name: &str, text: &str) -> Result<u64, String> {
    let trimmed = text.trim();
    let hex = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"));
    let parsed = match hex {
        Some(digits) => u64::from_str_radix(digits, 16),
        None => trimmed.parse(),
    };
    parsed.map_err(|error| {
        format!("{name}={text:?} is not a decimal or 0x-prefixed hexadecimal number: {error}")
    })
}

fn env_u64(name: &str, default: u64) -> u64 {
    let Some(raw) = std::env::var_os(name) else {
        return default;
    };
    let text = raw.to_string_lossy();
    if text.trim().is_empty() {
        return default;
    }
    parse_u64(name, &text).unwrap_or_else(|error| panic!("{error}"))
}

fn env_optional_u64(name: &str) -> Option<u64> {
    let raw = std::env::var_os(name)?;
    let text = raw.to_string_lossy();
    if text.trim().is_empty() {
        return None;
    }
    Some(env_u64(name, 0))
}

fn env_paths(name: &str) -> Vec<String> {
    let Some(raw) = std::env::var_os(name) else {
        return Vec::new();
    };
    raw.to_string_lossy()
        .split(',')
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .map(String::from)
        .collect()
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

/// Rich fork-closure seed covering `try_table`, `call_indirect`, multi-value, SIMD `v128`,
/// loops, `br_table`, globals, and nested blocks.
fn rich_closure_seed() -> Vec<u8> {
    common::module(&format!(
        "(module {SUSPEND}
           (type $v (func))
           (type $pair (func (param i32) (result i32 i32)))
           (tag $e (param i32))
           (memory 1)
           (global $counter (mut i32) (i32.const 0))
           (global $acc64 (mut i64) (i64.const 7))
           (table 2 funcref)
           (elem (i32.const 0) func $leafward $leafward)
           (func $leafward (drop (call $suspend (i32.const 0) (i32.const 65536))))
           (func $pair_work (type $pair) (param $x i32) (result i32 i32)
             (call $leafward)
             (local.get $x)
             (i32.add (local.get $x) (i32.const 5)))
           (func $f (param i32) (result i32) (local i64 v128)
             (local.set 2 (v128.const i32x4 1 2 3 4))
             (block $out
               (loop $again
                 (block $c1
                   (block $c0
                     (br_table $c0 $c1 $out (local.get 0)))
                   (call_indirect (type $v) (i32.const 0)))
                 (if (local.get 0)
                   (then (call $leafward))
                   (else (global.set $counter (i32.const 1))))
                 (block $caught (result i32)
                   (try_table (catch $e $caught)
                     (call $leafward)
                     (throw $e (i32.const 9)))
                   (i32.const 0))
                 (drop)
                 (local.set 2 (i32x4.add (local.get 2) (v128.const i32x4 5 6 7 8)))
                 (local.set 1 (i64.add (local.get 1) (i64x2.extract_lane 0 (local.get 2))))
                 (global.set $acc64 (i64.add (global.get $acc64) (local.get 1)))
                 (br_if $again (local.tee 0 (i32.sub (local.get 0) (i32.const 1))))))
             (local.get 0)
             (i32.const 9)
             (block (type $pair) (call $pair_work))
             i32.add
             i32.add)
           (func (export \"_start\") (drop (call $f (i32.const 2)))))"
    ))
}

/// Second rich seed with `try_table` `catch_all_ref` and deeper nested block structure.
fn nested_exn_seed() -> Vec<u8> {
    common::module(&format!(
        "(module {SUSPEND}
           (tag $boom (param i32))
           (func $leaf (result i32) (call $suspend (i32.const 1024) (i32.const 65536)))
           (func $work (param $n i32) (result i32) (local $acc i32)
             (block $outer
               (block $mid
                 (loop $lp
                   (block $caught (result exnref)
                     (try_table (catch_all_ref $caught)
                       (local.set $acc (i32.add (local.get $acc) (call $leaf)))
                       (if (i32.eqz (local.get $n))
                         (then (throw $boom (local.get $acc)))))
                     (br $mid))
                   (drop)
                   (local.set $n (i32.sub (local.get $n) (i32.const 1)))
                   (br_if $lp (i32.gt_s (local.get $n) (i32.const 0)))))
               (local.set $acc (i32.add (local.get $acc) (i32.const 11))))
             (local.get $acc))
           {PASS_ROOT})"
    ))
}

/// Runnable Wasmtime seed whose semantics-preserving `wasm-mutate` mutations must round-trip
/// identically on both same-instance and fresh-instance resume paths.
fn runnable_seed() -> Vec<u8> {
    common::program(
        r#"(type $indirect_sig (func (param i32) (result i32)))
           (type $pair_sig (func (param i32) (result i32 i32)))
           (tag $err (param i32))
           (global $g_sum (mut i32) (i32.const 10))
           (global $g_tag (mut i64) (i64.const 100))
           (table 2 funcref)
           (elem (i32.const 0) func $indirect_step $indirect_small)
           (func $indirect_step (type $indirect_sig) (param $x i32) (result i32)
             (local $v v128)
             (local.set $v (i32x4.splat (local.get $x)))
             (call $log (call $fork))
             (local.set $v (i32x4.add (local.get $v) (v128.const i32x4 1 2 3 4)))
             (call $log64 (i64x2.extract_lane 1 (local.get $v)))
             (i32.add (local.get $x) (i32x4.extract_lane 0 (local.get $v))))
           (func $indirect_small (type $indirect_sig) (param $x i32) (result i32)
             (call $log (call $suspend (i32.const 67584) (i32.const 256)))
             (i32.add (local.get $x) (i32.const 7)))
           (func $multi (type $pair_sig) (param $a i32) (result i32 i32)
             (local $b i32)
             (local.set $b (call $indirect_step (local.get $a)))
             (local.get $b)
             (i32.mul (local.get $b) (i32.const 3)))
           (func (export "_start") (result i32)
             (local $i i32)
             (local $acc i32)
             (local $p1 i32)
             (local $p2 i32)
             (block $done
               (loop $lp
                 (local.set $acc
                   (i32.add
                     (local.get $acc)
                     (call_indirect (type $indirect_sig)
                       (local.get $i)
                       (i32.and (local.get $i) (i32.const 1)))))
                 (block $caught (result i32)
                   (try_table (catch $err $caught)
                     (call $log (call $fork))
                     (if (i32.eq (local.get $i) (i32.const 1))
                       (then (throw $err (i32.add (local.get $acc) (i32.const 33))))))
                   (i32.const 5))
                 (local.set $acc (i32.add (local.get $acc)))
                 (global.set $g_sum (i32.add (global.get $g_sum) (local.get $acc)))
                 (global.set $g_tag (i64.add (global.get $g_tag) (i64.extend_i32_s (local.get $acc))))
                 (i32.store (i32.add (i32.const 80000) (i32.shl (local.get $i) (i32.const 2))) (local.get $acc))
                 (local.set $i (i32.add (local.get $i) (i32.const 1)))
                 (br_if $lp (i32.lt_u (local.get $i) (i32.const 2)))))
             (call $multi (local.get $acc))
             (local.set $p2)
             (local.set $p1)
             (call $log (local.get $p1))
             (call $log (local.get $p2))
             (call $log (global.get $g_sum))
             (call $log64 (global.get $g_tag))
             (i32.add (local.get $p1) (local.get $p2)))"#,
    )
}

/// Option sets for large real-world modules (`dash`, `CPython`): production split/outline limits
/// combined with lever and compact-capture variations so runs stay bounded.
fn external_transform_options() -> Vec<TransformOptions> {
    let mut out = Vec::new();
    for record_helpers in [true, false] {
        for compact in [INLINING_MAX_BODY_BYTES, 0, u32::MAX] {
            out.push(TransformOptions {
                levers: Levers { record_helpers },
                split_copies_above: SPLIT_COPIES_ABOVE,
                outline_above: OUTLINE_ABOVE,
                compact_captures_up_to: compact,
            });
        }
    }
    out
}

fn interrupt_options(case: u64) -> InterruptOptions {
    let policy = if case.is_multiple_of(2) {
        Policy::Circles
    } else {
        Policy::Entry
    };
    let interval = if case.is_multiple_of(3) {
        1
    } else {
        interrupt::INTERVAL
    };
    InterruptOptions {
        profile: Profile::Ordinary,
        interval,
        store_notes: None,
        policy,
    }
}

#[derive(Default, Debug)]
struct PipelineTally {
    cases: u64,
    analyze_ok: u64,
    analyze_admitted: u64,
    analyze_rejected: u64,
    analyze_err: u64,
    transform_ok: u64,
    transform_rejected: u64,
    transform_no_suspend: u64,
    transform_invalid: u64,
    process_ok: u64,
    process_fork_rejected: u64,
    process_fork_invalid: u64,
    process_interrupt_rejected: u64,
    rejected_by_rule: BTreeMap<&'static str, u64>,
    interrupt_reasons: BTreeMap<String, u64>,
    panics: u64,
    invalid: u64,
    failures: Vec<String>,
}

impl PipelineTally {
    fn record_failure(&mut self, kind: &str, detail: String) {
        if kind == "panic" {
            self.panics += 1;
        } else {
            self.invalid += 1;
        }
        if self.failures.len() < 16 {
            self.failures.push(detail);
        }
    }

    fn record_rules(&mut self, rejections: &[wafflify::admit::Rejection]) {
        for rejection in rejections {
            *self
                .rejected_by_rule
                .entry(rejection.rule.name())
                .or_default() += 1;
        }
    }

    fn record_interrupt_reason(&mut self, reason: &str) {
        let key = reason.split(':').next().unwrap_or(reason).trim().to_owned();
        if self.interrupt_reasons.len() < 16 || self.interrupt_reasons.contains_key(&key) {
            *self.interrupt_reasons.entry(key).or_default() += 1;
        }
    }
}

fn is_interrupt_pass_bug(reason: &str) -> bool {
    reason.starts_with("rewritten module failed validation")
        || reason.contains("does not name an if or br_if")
        || reason.contains("no body")
}

fn validate_wasm(bytes: &[u8], features: WasmFeatures) -> Result<(), String> {
    Validator::new_with_features(features)
        .validate_all(bytes)
        .map(|_| ())
        .map_err(|error| error.to_string())
}

fn check_analyze(input: &[u8], label: &str, tally: &mut PipelineTally) {
    let result = catch_unwind(AssertUnwindSafe(|| {
        analyze(input, &AnalyzeOptions::input(None))
    }));
    let Ok(outcome) = result else {
        tally.record_failure("panic", format!("{label}: analyze panicked"));
        return;
    };
    match outcome {
        Ok(analysis) => {
            tally.analyze_ok += 1;
            if analysis.rejections.is_empty() {
                tally.analyze_admitted += 1;
            } else {
                tally.analyze_rejected += 1;
            }
        }
        Err(error) => {
            tally.analyze_err += 1;
            if error.to_string().trim().is_empty() {
                tally.record_failure("invalid", format!("{label}: empty analyze error"));
            }
        }
    }
}

fn validate_transform_output(bytes: &[u8], label: &str, tally: &mut PipelineTally) -> bool {
    if let Err(error) = validate_wasm(bytes, WasmFeatures::all()) {
        tally.record_failure(
            "invalid",
            format!("{label}: transform output failed validation: {error}"),
        );
        return false;
    }
    let out_opts = AnalyzeOptions {
        side: Side::Output,
        ..AnalyzeOptions::input(None)
    };
    match analyze(bytes, &out_opts) {
        Ok(analysis) if analysis.rejections.is_empty() => true,
        Ok(analysis) => {
            tally.record_failure(
                "invalid",
                format!(
                    "{label}: transform output rejected as output: {:?}",
                    analysis.rejections
                ),
            );
            false
        }
        Err(error) => {
            tally.record_failure(
                "invalid",
                format!("{label}: transform output failed output analysis: {error}"),
            );
            false
        }
    }
}

fn check_transform(
    input: &[u8],
    options: &TransformOptions,
    label: &str,
    tally: &mut PipelineTally,
) -> Option<Vec<u8>> {
    let result = catch_unwind(AssertUnwindSafe(|| transform(input, options)));
    let Ok(outcome) = result else {
        tally.record_failure(
            "panic",
            format!("{label}: transform panicked ({options:?})"),
        );
        return None;
    };
    match outcome {
        Ok(transformed) => {
            tally.transform_ok += 1;
            validate_transform_output(&transformed.bytes, label, tally).then_some(transformed.bytes)
        }
        Err(TransformError::Rejected { rejections, .. }) => {
            tally.transform_rejected += 1;
            if rejections.is_empty() {
                tally.record_failure(
                    "invalid",
                    format!("{label}: TransformError::Rejected with empty rejections"),
                );
            }
            tally.record_rules(&rejections);
            None
        }
        Err(TransformError::NoSuspend) => {
            tally.transform_no_suspend += 1;
            None
        }
        Err(TransformError::Invalid(error)) => {
            tally.transform_invalid += 1;
            if error.message.trim().is_empty() {
                tally.record_failure("invalid", format!("{label}: empty TransformError::Invalid"));
            }
            None
        }
        Err(TransformError::Output(message)) => {
            tally.record_failure(
                "invalid",
                format!("{label}: TransformError::Output ({options:?}): {message}"),
            );
            None
        }
    }
}

fn check_process(
    input: &[u8],
    options: &ProcessOptions,
    label: &str,
    tally: &mut PipelineTally,
) -> Option<Vec<u8>> {
    let result = catch_unwind(AssertUnwindSafe(|| process(input, options)));
    let Ok(outcome) = result else {
        tally.record_failure("panic", format!("{label}: process panicked ({options:?})"));
        return None;
    };
    match outcome {
        Ok(processed) => {
            tally.process_ok += 1;
            if let Err(error) = validate_wasm(&processed.bytes, interrupt::FEATURES) {
                tally.record_failure(
                    "invalid",
                    format!("{label}: process output failed validation: {error}"),
                );
                return None;
            }
            Some(processed.bytes)
        }
        Err(ProcessError::Fork(TransformError::Output(message))) => {
            tally.record_failure(
                "invalid",
                format!("{label}: process fork TransformError::Output: {message}"),
            );
            None
        }
        Err(ProcessError::Fork(TransformError::Rejected { rejections, .. })) => {
            tally.process_fork_rejected += 1;
            if rejections.is_empty() {
                tally.record_failure(
                    "invalid",
                    format!("{label}: process fork Rejected with empty rejections"),
                );
            }
            None
        }
        Err(ProcessError::Fork(error)) => {
            tally.process_fork_invalid += 1;
            if error.to_string().trim().is_empty() {
                tally.record_failure("invalid", format!("{label}: empty process fork error"));
            }
            None
        }
        Err(ProcessError::Interrupt(error)) => {
            tally.process_interrupt_rejected += 1;
            tally.record_interrupt_reason(&error.reason);
            if is_interrupt_pass_bug(&error.reason) {
                tally.record_failure(
                    "invalid",
                    format!("{label}: process interrupt pass bug: {error}"),
                );
                return None;
            }
            if error.reason.trim().is_empty() {
                tally.record_failure("invalid", format!("{label}: empty interrupt error"));
            }
            None
        }
    }
}

fn run_pipeline(
    input: &[u8],
    case: u64,
    options_pool: &[TransformOptions],
    label: &str,
    tally: &mut PipelineTally,
) -> (Option<Vec<u8>>, Option<Vec<u8>>) {
    tally.cases += 1;
    let transform_opts = options_pool[(case % options_pool.len() as u64) as usize];
    let process_opts = ProcessOptions {
        transform: transform_opts,
        interrupt: interrupt_options(case),
    };
    check_analyze(input, label, tally);
    let transformed = check_transform(input, &transform_opts, label, tally);
    let processed = check_process(input, &process_opts, label, tally);
    (transformed, processed)
}

fn random_length(rng: &mut Random, case: u64) -> usize {
    match case % 5 {
        0 => rng.range(16),
        1 => rng.range(128),
        2 => rng.range(512),
        3 => rng.range(MAX_ARBITRARY_LEN + 1),
        _ => 1 + rng.range(MAX_ARBITRARY_LEN),
    }
}

fn random_bytes(rng: &mut Random, case: u64) -> Vec<u8> {
    let len = random_length(rng, case);
    let mut bytes = vec![0u8; len];
    rng.fill(&mut bytes);
    bytes
}

fn header_prefixed_random_bytes(rng: &mut Random, case: u64) -> Vec<u8> {
    let payload_len = random_length(rng, case).min(MAX_ARBITRARY_LEN - WASM_HEADER.len());
    let mut bytes = Vec::with_capacity(WASM_HEADER.len() + payload_len);
    bytes.extend_from_slice(&WASM_HEADER);
    bytes.resize(WASM_HEADER.len() + payload_len, 0);
    rng.fill(&mut bytes[WASM_HEADER.len()..]);
    bytes
}

fn multi_byte_mutation(seed: &[u8], rng: &mut Random) -> Vec<u8> {
    let mut bytes = seed.to_vec();
    let edits = 1 + rng.range(8);
    for _ in 0..edits {
        if bytes.is_empty() {
            bytes.push(rng.next() as u8);
            continue;
        }
        match rng.range(4) {
            0 => {
                let pos = rng.range(bytes.len());
                bytes[pos] = rng.next() as u8;
            }
            1 => {
                let pos = rng.range(bytes.len());
                bytes[pos] ^= 1u8 << rng.range(8);
            }
            2 if bytes.len() < MAX_ARBITRARY_LEN => {
                let pos = rng.range(bytes.len() + 1);
                bytes.insert(pos, rng.next() as u8);
            }
            _ => {
                let pos = rng.range(bytes.len());
                bytes.remove(pos);
            }
        }
    }
    bytes
}

fn run_truncation_and_byte_flips(
    seeds: &[Vec<u8>],
    options_pool: &[TransformOptions],
    tally: &mut PipelineTally,
) {
    let mut case = 0u64;
    for (seed_idx, seed) in seeds.iter().enumerate() {
        for len in 0..seed.len() {
            let label = format!("truncate seed={seed_idx} len={len}");
            run_pipeline(&seed[..len], case, options_pool, &label, tally);
            case += 1;
        }
    }
    let primary = &seeds[0];
    let step = (primary.len() / 64).max(1);
    let mut mutated = primary.clone();
    for pos in (0..primary.len()).step_by(step) {
        let original = primary[pos];
        for value in INTERESTING_BYTES {
            mutated[pos] = value;
            let label = format!("single-byte pos={pos} val={value:#x}");
            run_pipeline(&mutated, case, options_pool, &label, tally);
            case += 1;
        }
        mutated[pos] = original;
    }
}

#[test]
fn arbitrary_bytes_and_hostile_inputs_never_panic_or_emit_invalid_wasm() {
    let started = Instant::now();
    let seed = env_u64(SEED_VAR, DEFAULT_SEED);
    let arbitrary_cases = env_u64(ARBITRARY_CASES_VAR, DEFAULT_ARBITRARY_CASES);
    let options_pool = oracle::all_options();
    let seeds = [rich_closure_seed(), nested_exn_seed(), runnable_seed()];
    let mut tally = PipelineTally::default();

    run_truncation_and_byte_flips(&seeds, &options_pool, &mut tally);

    let mut rng = Random::new(seed);
    let base_case = tally.cases;
    for i in 0..arbitrary_cases {
        let (kind, bytes) = match i % 3 {
            0 => ("random", random_bytes(&mut rng, i)),
            1 => ("header", header_prefixed_random_bytes(&mut rng, i)),
            _ => {
                let base = &seeds[(i as usize / 3) % seeds.len()];
                ("multi-mut", multi_byte_mutation(base, &mut rng))
            }
        };
        let label = format!("arbitrary({kind}) seed={seed:#x} i={i}");
        run_pipeline(&bytes, base_case + i, &options_pool, &label, &mut tally);
    }

    let elapsed_ms = started.elapsed().as_millis();
    eprintln!(
        "g3 arbitrary: seed={seed:#x} arbitrary_cases={arbitrary_cases} total_cases={} \
         analyze_ok={} analyze_err={} transform_ok={} transform_rejected={} \
         process_ok={} panics={} invalid={} elapsed_ms={elapsed_ms} rules={:?}",
        tally.cases,
        tally.analyze_ok,
        tally.analyze_err,
        tally.transform_ok,
        tally.transform_rejected,
        tally.process_ok,
        tally.panics,
        tally.invalid,
        tally.rejected_by_rule,
    );
    assert_eq!(tally.panics, 0, "panics: {:?}", tally.failures);
    assert_eq!(tally.invalid, 0, "invalid outputs: {:?}", tally.failures);
    assert!(tally.transform_ok > 0, "expected some valid transforms");
}

fn produce_mutation(
    input: &[u8],
    mutation_seed: u64,
    preserve_semantics: bool,
    fuel: u64,
) -> Option<Vec<u8>> {
    let mut mutate = WasmMutate::default();
    mutate
        .seed(mutation_seed)
        .preserve_semantics(preserve_semantics)
        .fuel(fuel);
    let iter = mutate.run(input).ok()?;
    iter.take(4).flatten().next()
}

fn produce_stepped_mutation(
    input: &[u8],
    mutation_seed: u64,
    preserve_semantics: bool,
    fuel: u64,
    chain_two_steps: bool,
) -> Option<Vec<u8>> {
    let first = produce_mutation(input, mutation_seed, preserve_semantics, fuel)?;
    if !chain_two_steps {
        return Some(first);
    }
    let second_seed = mutation_seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) ^ 0xa076_1d64_78bd_642f;
    Some(produce_mutation(&first, second_seed, preserve_semantics, fuel).unwrap_or(first))
}

fn verify_round_trip(
    engines: &oracle::Engines,
    original: &[u8],
    expected: &oracle::Outcome,
    candidate: &[u8],
    label: &str,
    tally: &mut PipelineTally,
) {
    let compared = catch_unwind(AssertUnwindSafe(|| {
        oracle::compare(engines, original, candidate, expected)
    }));
    match compared {
        Ok(Ok(oracle::Comparison::Matched { forks })) if forks > 0 => {}
        Ok(Ok(other)) => tally.record_failure(
            "invalid",
            format!("{label}: round-trip did not match with forks: {other:?}"),
        ),
        Ok(Err(mismatch)) => tally.record_failure(
            "invalid",
            format!("{label}: semantics-preserving round-trip mismatch: {mismatch:?}"),
        ),
        Err(_) => tally.record_failure("panic", format!("{label}: oracle::compare panicked")),
    }
}

#[test]
fn wasm_mutate_fixed_corpus_validates_and_preserves_semantics() {
    let started = Instant::now();
    let seed = env_u64(SEED_VAR, DEFAULT_SEED);
    let target_cases = env_u64(MUTATE_CASES_VAR, DEFAULT_MUTATE_CASES);
    let fuel = env_u64(MUTATE_FUEL_VAR, DEFAULT_MUTATE_FUEL);
    let options_pool = oracle::all_options();

    let rich = rich_closure_seed();
    let nested = nested_exn_seed();
    let runnable = runnable_seed();
    let seeds: [(&str, &[u8], bool); 3] = [
        ("rich_closure", &rich, false),
        ("nested_exn", &nested, false),
        ("runnable", &runnable, true),
    ];

    for (name, base, _) in &seeds {
        let base_proc = process(base, &ProcessOptions::default())
            .unwrap_or_else(|error| panic!("seed {name} failed baseline process: {error}"));
        assert!(
            base_proc.fork.is_some(),
            "seed {name} must exercise fork transform"
        );
    }

    let engines = oracle::engine();
    let expected = oracle::reference(&engines, &runnable);
    assert!(
        expected.end.finished() && expected.suspends > 0,
        "runnable seed must finish with forks: {expected:?}"
    );

    let mut tally = PipelineTally::default();
    let mut rng = Random::new(seed ^ 0x9e37_79b9_7f4a_7c15);
    let mut produced_preserve_true = 0u64;
    let mut produced_preserve_false = 0u64;
    let mut round_tripped = 0u64;
    let max_attempts = target_cases.saturating_mul(6).max(24);
    let mut attempts = 0u64;

    while tally.cases < target_cases && attempts < max_attempts {
        let preserve = attempts.is_multiple_of(2);
        let (name, base, is_runnable) = seeds[(attempts as usize / 2) % seeds.len()];
        let mutation_seed = rng.next();
        let chain = attempts.is_multiple_of(4);
        attempts += 1;

        let Some(mutated) = produce_stepped_mutation(base, mutation_seed, preserve, fuel, chain)
        else {
            continue;
        };
        if preserve {
            produced_preserve_true += 1;
        } else {
            produced_preserve_false += 1;
        }

        let label = format!(
            "mutate({name}) preserve={preserve} seed={mutation_seed:#x} case={}",
            tally.cases
        );
        let (transformed, processed) =
            run_pipeline(&mutated, tally.cases, &options_pool, &label, &mut tally);
        if !is_runnable || !preserve {
            continue;
        }
        if let Some(bytes) = transformed {
            let rt_label = format!("{label} transform");
            verify_round_trip(
                &engines, &runnable, &expected, &bytes, &rt_label, &mut tally,
            );
            round_tripped += 1;
        }
        if let Some(bytes) = processed {
            let rt_label = format!("{label} process");
            verify_round_trip(
                &engines, &runnable, &expected, &bytes, &rt_label, &mut tally,
            );
            round_tripped += 1;
        }
    }

    let elapsed_ms = started.elapsed().as_millis();
    eprintln!(
        "g3 wasm-mutate corpus: seed={seed:#x} attempts={attempts} produced={} \
         preserve_true={produced_preserve_true} preserve_false={produced_preserve_false} \
         transform_ok={} process_ok={} round_tripped={round_tripped} \
         panics={} invalid={} elapsed_ms={elapsed_ms} rules={:?}",
        tally.cases,
        tally.transform_ok,
        tally.process_ok,
        tally.panics,
        tally.invalid,
        tally.rejected_by_rule,
    );
    assert_eq!(tally.panics, 0, "panics: {:?}", tally.failures);
    assert_eq!(tally.invalid, 0, "invalid outputs: {:?}", tally.failures);
    assert!(
        produced_preserve_true > 0,
        "no preserve_semantics=true mutations produced"
    );
    assert!(
        produced_preserve_false > 0,
        "no preserve_semantics=false mutations produced"
    );
    assert!(
        round_tripped > 0,
        "no semantics-preserving runnable mutations round-tripped"
    );
}

fn mutate_external_file(
    path: &str,
    seed: u64,
    target_cases: u64,
    fuel: u64,
    max_duration: Option<Duration>,
) {
    let started = Instant::now();
    let bytes = std::fs::read(Path::new(path))
        .unwrap_or_else(|error| panic!("failed to read {path}: {error}"));
    let digest = sha256_hex(&bytes);
    let baseline = analyze(&bytes, &AnalyzeOptions::input(None))
        .unwrap_or_else(|error| panic!("baseline analyze failed for {path}: {error}"));
    assert!(
        baseline.rejections.is_empty(),
        "baseline {path} was rejected: {:?}",
        baseline.rejections
    );
    assert!(
        baseline.canonical.functions > 0,
        "baseline {path} has empty fork closure"
    );

    let options_pool = external_transform_options();
    let mut tally = PipelineTally::default();
    let mut rng = Random::new(seed);
    let mut attempts = 0u64;
    let mut preserve_true = 0u64;
    let mut preserve_false = 0u64;
    let max_attempts = target_cases.saturating_mul(8).max(32);

    while tally.cases < target_cases && attempts < max_attempts {
        if let Some(limit) = max_duration
            && started.elapsed() >= limit
        {
            break;
        }
        let preserve = attempts.is_multiple_of(2);
        let mutation_seed = rng.next();
        let chain = attempts.is_multiple_of(4);
        attempts += 1;

        let Some(mutated) = produce_stepped_mutation(&bytes, mutation_seed, preserve, fuel, chain)
        else {
            continue;
        };
        if preserve {
            preserve_true += 1;
        } else {
            preserve_false += 1;
        }
        let label = format!(
            "external({path}) preserve={preserve} seed={mutation_seed:#x} case={}",
            tally.cases
        );
        run_pipeline(&mutated, tally.cases, &options_pool, &label, &mut tally);
    }

    let elapsed_ms = started.elapsed().as_millis();
    eprintln!(
        "g3 external mutate: input={path} sha256={digest} bytes={} closure_functions={} \
         seed={seed:#x} fuel={fuel} attempted={attempts} produced={} \
         preserve_true={preserve_true} preserve_false={preserve_false} \
         analyze_ok={} analyze_err={} transform_ok={} transform_rejected={} \
         transform_no_suspend={} transform_invalid={} process_ok={} \
         process_fork_rejected={} process_interrupt_rejected={} \
         panics={} invalid={} elapsed_ms={elapsed_ms} rejected_by_rule={:?} \
         interrupt_reasons={:?}",
        bytes.len(),
        baseline.canonical.functions,
        tally.cases,
        tally.analyze_ok,
        tally.analyze_err,
        tally.transform_ok,
        tally.transform_rejected,
        tally.transform_no_suspend,
        tally.transform_invalid,
        tally.process_ok,
        tally.process_fork_rejected,
        tally.process_interrupt_rejected,
        tally.panics,
        tally.invalid,
        tally.rejected_by_rule,
        tally.interrupt_reasons,
    );
    assert_eq!(tally.panics, 0, "{path} panics: {:?}", tally.failures);
    assert_eq!(tally.invalid, 0, "{path} invalid: {:?}", tally.failures);
    assert!(
        tally.cases > 0,
        "{path}: produced zero mutations after {attempts} attempts"
    );
}

#[test]
fn wasm_mutate_configured_inputs() {
    let inputs = env_paths(MUTATE_INPUTS_VAR);
    if inputs.is_empty() {
        return;
    }
    let seed = env_u64(SEED_VAR, DEFAULT_SEED);
    let cases = env_u64(MUTATE_CASES_VAR, DEFAULT_MUTATE_CASES);
    let fuel = env_u64(MUTATE_FUEL_VAR, DEFAULT_MUTATE_FUEL);
    let max_duration = env_optional_u64(MUTATE_MAX_SECS_VAR).map(Duration::from_secs);
    for (index, path) in inputs.iter().enumerate() {
        let input_seed = seed.wrapping_add((index as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15));
        mutate_external_file(path, input_seed, cases, fuel, max_duration);
    }
}

#[test]
fn g3_env_number_parsing_accepts_decimal_and_hex() {
    assert_eq!(parse_u64(SEED_VAR, "42").unwrap(), 42);
    assert_eq!(parse_u64(SEED_VAR, "0xdeadbeef").unwrap(), 0xdead_beef);
    assert_eq!(parse_u64(SEED_VAR, "0XCAFE").unwrap(), 0xcafe);
    for bad in ["", "0x", "xyz", "-1"] {
        assert!(parse_u64(SEED_VAR, bad).is_err(), "{bad}");
    }
}
