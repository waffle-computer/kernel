//! The fuzz sweep (S4 §7 G3) through both `transform` and `process`: every generated program
//! round-trips on both resume paths (whole-closure companion on SameInstance and stack-subset
//! companion on FreshInstance, with arena walking), rotating levers, thresholds, and interrupt
//! policies across cases.

mod oracle;
mod sweep;

use sweep::{Applied, Pass, Sweep};
use wafflify::functions::FunctionMap;
use wafflify::interrupt::{InterruptOptions, Policy};
use wafflify::{
    ProcessError, ProcessOptions, TransformError, TransformOptions, process, transform,
};
use wasm_encoder::{NameMap, NameSection, Section};
use wasmparser::{KnownCustom, Name, Parser, Payload};

const DEFAULT_CASES: u64 = 1000;
const NOT_VALID: &str = "original module is not valid WebAssembly";

struct Transform;

impl Pass for Transform {
    fn apply(&self, wasm: &[u8], case: u64) -> Result<Applied, String> {
        let options = options(case);
        // Exercise both standalone transform and full process (Countdown + Entry policies).
        let mode = case % 3;
        if mode == 0 {
            return match transform(wasm, &options) {
                Ok(output) => Ok(Applied::Output(output.bytes)),
                Err(TransformError::Rejected { rejections, .. }) => Ok(Applied::Rejected(
                    rejections
                        .iter()
                        .map(|rejection| rejection.rule.name())
                        .collect(),
                )),
                Err(error) => Err(format!("{options:?}: {error}")),
            };
        }
        let policy = if mode == 1 {
            Policy::Countdown
        } else {
            Policy::Entry
        };
        let proc_options = ProcessOptions {
            transform: options,
            interrupt: InterruptOptions {
                policy,
                interval: if case.is_multiple_of(2) { 1 } else { 4096 },
                ..InterruptOptions::default()
            },
        };
        match process(wasm, &proc_options) {
            Ok(processed) => Ok(Applied::Output(attach_names(
                processed.bytes,
                wasm,
                &processed.functions,
            ))),
            Err(ProcessError::Fork(TransformError::Rejected { rejections, .. })) => {
                Ok(Applied::Rejected(
                    rejections
                        .iter()
                        .map(|rejection| rejection.rule.name())
                        .collect(),
                ))
            }
            Err(ProcessError::Interrupt(error)) if error.reason.starts_with(NOT_VALID) => {
                Ok(Applied::Rejected(vec!["interrupt"]))
            }
            Err(error) => Err(format!("{proc_options:?}: {error}")),
        }
    }

    fn fuel_retries_allowed(&self, case: u64) -> u32 {
        oracle::fuel_retries_allowed(&options(case))
    }
}

/// The option set case `case` runs under: the sets rotate across cases.
fn options(case: u64) -> TransformOptions {
    let options = oracle::all_options();
    options[(case % options.len() as u64) as usize]
}

/// Reattaches the input's function names through `FunctionMap` onto processed bytes so traps in
/// `main` or synthesized companions report their original function names to the oracle.
fn attach_names(mut processed: Vec<u8>, source: &[u8], functions: &FunctionMap) -> Vec<u8> {
    let mut source_names = std::collections::BTreeMap::<u32, String>::new();
    for payload in Parser::new(0).parse_all(source) {
        let Ok(Payload::CustomSection(reader)) = payload else {
            continue;
        };
        let KnownCustom::Name(section) = reader.as_known() else {
            continue;
        };
        for subsection in section.into_iter().flatten() {
            let Name::Function(map) = subsection else {
                continue;
            };
            for naming in map.into_iter().flatten() {
                source_names.insert(naming.index, String::from(naming.name));
            }
        }
    }
    if source_names.is_empty() {
        return processed;
    }
    let mut names = NameMap::new();
    for run in functions.runs() {
        for offset in 0..run.count {
            if let Some(name) = source_names.get(&(run.source + offset)) {
                names.append(run.output + offset, name);
            }
        }
    }
    let mut section = NameSection::new();
    section.functions(&names);
    section.append_to(&mut processed);
    processed
}

#[test]
fn generated_programs_round_trip() {
    let sweep = Sweep::from_env(DEFAULT_CASES);
    let tally = sweep::run(&Transform, sweep);
    eprintln!(
        "fuzz sweep: {} cases from seed {:#x}: {tally:?}",
        sweep.cases, sweep.seed
    );
    assert!(
        tally.mismatches.is_empty(),
        "mismatches: {:?}",
        tally.mismatches
    );
    assert!(
        tally.too_slow.is_empty(),
        "cases that needed more fuel retries than their option set allows: {:?}",
        tally.too_slow
    );
    assert!(tally.forked > 0, "no case forked: {tally:?}");
}
