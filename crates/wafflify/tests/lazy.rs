//! Slice 3a conformance tests for on-demand companion synthesis, `wafflify.rewind_map`,
//! cross-module linking, and the checked arena walker.

mod common;
mod oracle;

use common::{PASS_ROOT, SUSPEND, module, program};
use oracle::{Comparison, End, round_trip, synthesize_companion};
use wafflify::abi::{self, chunk, header, record};
use wafflify::arena;
use wafflify::interrupt::{InterruptOptions, Policy, Profile};
use wafflify::lazy::{SynthesisOptions, TargetOrdinals};
use wafflify::rewind_map::{ClosureKind, MapProfile, RewindMap};
use wafflify::{ProcessOptions, TransformOptions, process, transform};
use wasmparser::{Parser, Payload, TypeRef};

/// Helper running `process` (with Countdown and Entry policies) through the linked-module oracle.
fn check_processed(body: &str, expected_forks: u32) {
    let input = program(body);
    let engines = oracle::engine();
    let expected = oracle::reference(&engines, &input);
    assert!(
        matches!(expected.end, End::Returned(_)),
        "reference ended with {:?}",
        expected.end
    );
    for policy in [Policy::Circles, Policy::Entry] {
        let options = ProcessOptions {
            interrupt: InterruptOptions {
                policy,
                interval: 7,
                store_notes: None,
                profile: Profile::Ordinary,
            },
            ..ProcessOptions::default()
        };
        let processed = process(&input, &options).expect("process");
        let comparison = oracle::compare(&engines, &input, &processed.bytes, &expected)
            .unwrap_or_else(|mismatch| panic!("{policy:?}: {mismatch:?}"));
        assert_eq!(
            comparison,
            Comparison::Matched {
                forks: expected_forks
            }
        );
    }
}

/// P1 #1: Compact capture function where site 0 spills an operand (`7 + fork()`) while site 1 has
/// no spill. Resuming from BOTH sites must reconstruct the union saved set without mismatching
/// per-site vs union synthetic locals.
#[test]
fn compact_spill_at_one_site_round_trips_both_sites() {
    let body = r#"(func $worker (param $x i32) (result i32)
        (local $y i64)
        (local.set $y (i64.extend_i32_u (local.get $x)))
        ;; Site 0 has `i32.const 7` beneath the call (spilled into a synthetic temp).
        (local.set $x (i32.add (i32.const 7) (call $fork)))
        (call $log64 (local.get $y))
        ;; Site 1 has no operand beneath the call.
        (call $log (call $fork))
        (local.get $x))
      (func (export "_start")
        (call $log (call $worker (i32.const 19))))"#;
    let input = program(body);
    let processed = process(&input, &ProcessOptions::default()).expect("process");
    let map = RewindMap::extract(&processed.bytes).expect("rewind map");
    let worker_entry = map
        .closures
        .iter()
        .find(|entry| entry.compact && entry.site_count == 2)
        .expect("worker must be compact with 2 sites");
    assert_eq!(worker_entry.kind, ClosureKind::Lazy);
    let (_, forks) = round_trip(&input);
    assert_eq!(forks, 2);
    check_processed(body, 2);
}

/// A copy made on demand comes from a body in which the length of each move is tested already.
#[test]
fn a_copy_on_demand_moves_what_the_function_moves() {
    let body = r#"(func $worker (param $length i32) (result i32)
        (local $round i32)
        (loop $again
          (memory.fill (i32.const 131072) (local.get $round) (local.get $length))
          (call $log (call $fork))
          (memory.copy (i32.const 131000) (i32.const 131072) (local.get $length))
          (call $log (i32.load8_u (i32.const 131000)))
          (local.set $length (i32.add (local.get $length) (i32.const 2000)))
          (br_if $again
            (i32.lt_u (local.tee $round (i32.add (local.get $round) (i32.const 1))) (i32.const 3))))
        (i32.add (local.get $length) (i32.load8_u (i32.const 135000))))
      (func (export "_start")
        (call $log (call $worker (i32.const 1000))))"#;
    let input = program(body);
    let processed = process(&input, &ProcessOptions::default()).expect("process");
    assert_eq!(processed.interrupt.moves, 2);
    let map = RewindMap::extract(&processed.bytes).expect("rewind map");
    assert!(
        map.closures
            .iter()
            .any(|entry| entry.kind == ClosureKind::Lazy && entry.site_count == 1)
    );
    check_processed(body, 3);
}

/// Only a function on a circle of calls checks in as it is entered, and both kinds get right copies.
#[test]
fn a_copy_on_demand_comes_from_a_function_with_or_without_a_check() {
    let body = r#"(func $circle (param $left i32) (result i32)
        (if (result i32) (i32.eqz (local.get $left))
          (then (call $log (call $fork)) (i32.const 5))
          (else (i32.add (local.get $left)
            (call $circle (i32.sub (local.get $left) (i32.const 1)))))))
      (func $straight (param $x i32) (result i32)
        (call $log (i32.add (local.get $x) (call $fork)))
        (i32.add (local.get $x) (call $circle (i32.const 3))))
      (func (export "_start")
        (call $log (call $straight (i32.const 11))))"#;
    let processed = process(&program(body), &ProcessOptions::default()).expect("process");
    assert_eq!(processed.interrupt.entries, 1);
    let map = RewindMap::extract(&processed.bytes).expect("rewind map");
    let lazy = map
        .closures
        .iter()
        .filter(|entry| entry.kind == ClosureKind::Lazy);
    assert!(lazy.count() > 1, "a copy of a function without a check");
    check_processed(body, 2);
}

/// P1 #2: Unbounded guest table `(table 4 funcref)` must preserve `maximum: None` in `main`,
/// `wafflify.rewind_map`, and companion imports — never fabricating a `maximum`.
#[test]
fn unbounded_guest_table_preserves_absent_maximum() {
    let body = r#"(type $unary (func (param i32) (result i32)))
      (table $unbounded 4 funcref)
      (elem (table $unbounded) (i32.const 0) func $callee)
      (func $callee (param i32) (result i32)
        (i32.add (local.get 0) (call $fork)))
      (func (export "_start")
        (call $log (call_indirect $unbounded (type $unary) (i32.const 10) (i32.const 0)))
        (call $log (table.size $unbounded)))"#;
    let input = program(body);
    let processed = process(&input, &ProcessOptions::default()).expect("process");
    let map = RewindMap::extract(&processed.bytes).expect("rewind map");
    let guest = map
        .guest_tables
        .iter()
        .find(|t| t.table_idx == 0)
        .expect("table 0 bound");
    assert_eq!(guest.minimum, 4);
    assert_eq!(guest.maximum, None, "must not fabricate maximum");

    let companion = synthesize_companion(
        &processed.bytes,
        TargetOrdinals::All,
        &SynthesisOptions::default(),
    )
    .expect("companion");
    let mut imported_guest_max = Some(Some(999u64));
    for payload in Parser::new(0).parse_all(&companion.bytes) {
        if let Payload::ImportSection(reader) = payload.expect("parse") {
            for import in reader.into_imports() {
                let import = import.expect("import");
                if import.name == "__wafflify_table_0" {
                    let TypeRef::Table(ty) = import.ty else {
                        panic!("expected table import");
                    };
                    assert_eq!(ty.initial, 4);
                    imported_guest_max = Some(ty.maximum);
                }
            }
        }
    }
    assert_eq!(imported_guest_max, Some(None));
    check_processed(body, 1);
}

/// P1 #2: A second read-only guest table accessed ONLY via `table.get` and `table.size` after a
/// fork inside a lazy function, plus an inert `elem.drop` inside that lazy function.
#[test]
fn read_only_second_guest_table_and_elem_drop_in_lazy_function() {
    let body = r#"(table $t0 1 funcref)
      (table $t1 3 funcref)
      (elem (table $t1) (i32.const 1) func $helper)
      (elem $passive func $helper)
      (func $helper (result i32) (i32.const 55))
      (func $lazy_reader (result i32)
        (elem.drop $passive)
        (drop (call $fork))
        (i32.add
          (table.size $t1)
          (i32.add
            (ref.is_null (table.get $t1 (i32.const 0)))
            (i32.mul (i32.const 10) (ref.is_null (table.get $t1 (i32.const 1)))))))
      (func (export "_start")
        (call $log (call $lazy_reader)))"#;
    let input = program(body);
    let processed = process(&input, &ProcessOptions::default()).expect("process");
    let map = RewindMap::extract(&processed.bytes).expect("rewind map");
    let t1 = map
        .guest_tables
        .iter()
        .find(|t| t.table_idx == 1)
        .expect("table 1 bound for table.get/table.size");
    assert_eq!((t1.minimum, t1.maximum), (3, None));
    assert!(
        map.closures
            .iter()
            .all(|c| c.site_count == 0 || matches!(c.kind, ClosureKind::Lazy)),
        "lazy reader should stay lazy"
    );
    check_processed(body, 1);
}

/// Cross-module `try_table` / `WebAssembly.Tag` throwing and catching in BOTH directions:
/// (1) normal `main` callee throws -> caught in resumed lazy companion frame;
/// (2) resumed lazy companion frame throws -> caught in normal `main` caller (non-closure handler)
/// and in another resumed lazy companion frame.
#[test]
fn cross_module_exceptions_match_in_both_directions() {
    let body = r#"(tag $boom (param i32))
      (func $main_thrower (param $v i32)
        (throw $boom (local.get $v)))
      (func $lazy_thrower (param $v i32)
        (drop (call $fork))
        (throw $boom (local.get $v)))
      (func $lazy_catcher (param $mode i32) (result i32)
        (block $caught (result i32)
          (try_table (catch $boom $caught)
            (drop (call $fork))
            (if (local.get $mode)
              (then (call $main_thrower (i32.const 41)))
              (else (call $lazy_thrower (i32.const 42)))))
          (return (i32.const 0)))
        (i32.add (i32.const 100)))
      (func (export "_start")
        (call $log (call $lazy_catcher (i32.const 1)))
        (call $log (call $lazy_catcher (i32.const 0))))"#;
    let input = program(body);
    let (_, forks) = round_trip(&input);
    assert_eq!(forks, 3);
    check_processed(body, 3);
}

/// Mutable `v128` globals, immutable numeric globals, `ref.func` identity, and immutable
/// reference global eager escape all round-trip cleanly across `main` and companion.
#[test]
fn globals_v128_ref_func_and_eager_escapes() {
    let body = r#"(global $mut_v128 (mut v128) (v128.const i64x2 11 22))
      (global $imm_i64 i64 (i64.const 999))
      (global $imm_v128 v128 (v128.const i64x2 33 44))
      (global $imm_ref funcref (ref.func $target))
      (elem declare func $target)
      (func $target (result i32) (i32.const 7))
      (func $lazy_user (result i64)
        (global.set $mut_v128 (v128.const i64x2 101 202))
        (drop (call $fork))
        (call $log (ref.is_null (ref.func $target)))
        (i64.add
          (global.get $imm_i64)
          (i64.add
            (i64x2.extract_lane 0 (global.get $mut_v128))
            (i64x2.extract_lane 1 (global.get $imm_v128)))))
      (func $eager_ref_global_reader (result i32)
        (drop (call $fork))
        (ref.is_null (global.get $imm_ref)))
      (func (export "_start")
        (call $log64 (call $lazy_user))
        (call $log (call $eager_ref_global_reader)))"#;
    let input = program(body);
    let processed = process(&input, &ProcessOptions::default()).expect("process");
    let map = RewindMap::extract(&processed.bytes).expect("rewind map");
    let eager_count = map
        .closures
        .iter()
        .filter(|c| matches!(c.kind, ClosureKind::Eager { .. }))
        .count();
    let lazy_count = map
        .closures
        .iter()
        .filter(|c| matches!(c.kind, ClosureKind::Lazy))
        .count();
    assert_eq!(
        eager_count, 1,
        "only $eager_ref_global_reader hits immutable-ref-global escape"
    );
    assert!(lazy_count >= 2, "$lazy_user and _start stay lazy");
    let (_, forks) = round_trip(&input);
    assert_eq!(forks, 2);
    check_processed(body, 2);
}

/// Supervised threaded module: `main` has no `memory` export (imports shared `env.memory`),
/// `__wafflify_funcs` leaves `start` and raw wait/fatal imports as holes while including wait
/// wrappers, and companion synthesis succeeds with `Profile::Supervised`.
#[test]
fn supervised_threaded_companion_synthesizes_and_omits_start_from_funcs_table() {
    let input = module(include_str!("fixtures/threaded.wat"));
    let mut options = ProcessOptions::default();
    options.interrupt.profile = Profile::Supervised;
    let processed = process(&input, &options).expect("process supervised");
    let map = RewindMap::extract(&processed.bytes).expect("rewind map");
    assert_eq!(map.profile, MapProfile::Supervised);
    assert!(map.start_fidx.is_some());
    assert!(map.wait_wrappers.is_some());
    assert!(map.raw_wait_fidxs.is_some());
    let holes = map.func_holes();
    assert!(holes.contains(&map.start_fidx.unwrap()));
    assert!(holes.contains(&map.fatal_fidx.unwrap()));
    let [rw32, rw64] = map.raw_wait_fidxs.unwrap();
    assert!(holes.contains(&rw32) && holes.contains(&rw64));
    let [ww32, ww64] = map.wait_wrappers.unwrap();
    assert!(!holes.contains(&ww32) && !holes.contains(&ww64));

    // Verify `start` never appears in any element segment of `main`.
    let start_fidx = map.start_fidx.unwrap();
    for payload in Parser::new(0).parse_all(&processed.bytes) {
        if let Payload::ElementSection(reader) = payload.expect("parse") {
            for elem in reader {
                let elem = elem.expect("elem");
                if let wasmparser::ElementItems::Functions(funcs) = elem.items {
                    for f in funcs {
                        assert_ne!(
                            f.expect("fidx"),
                            start_fidx,
                            "start must not be in elements"
                        );
                    }
                }
            }
        }
    }

    // Whole-closure companion synthesizes and passes Profile::Supervised validation.
    let companion = synthesize_companion(
        &processed.bytes,
        TargetOrdinals::All,
        &SynthesisOptions::default(),
    )
    .expect("supervised companion");
    assert!(!companion.ordinals.is_empty());
    assert_eq!(companion.cutoff_breaches, 0);
}

/// Producer reservation: inputs importing `wafflify.suspend` that export any `__wafflify_*` name
/// or embed a `wafflify.rewind_map` custom section are rejected with `intrinsic-after-pass`.
#[test]
fn reserves_wafflify_export_prefix_and_rewind_map_custom_section() {
    let prefixed = format!(r#"(module {SUSPEND} (func (export "__wafflify_custom")) {PASS_ROOT})"#);
    let err = transform(&module(&prefixed), &TransformOptions::default())
        .err()
        .expect("must reject");
    let wafflify::TransformError::Rejected { rejections, .. } = err else {
        panic!("expected rejection, got {err}");
    };
    assert_eq!(rejections[0].rule.name(), "intrinsic-after-pass");

    let mut with_map = module(&format!(r#"(module {SUSPEND} {PASS_ROOT})"#));
    let section = wasm_encoder::CustomSection {
        name: std::borrow::Cow::Borrowed(abi::REWIND_MAP_SECTION),
        data: std::borrow::Cow::Borrowed(&[2, 0, 0]),
    };
    wasm_encoder::Section::append_to(&section, &mut with_map);
    let err = transform(&with_map, &TransformOptions::default())
        .err()
        .expect("must reject embedded rewind_map");
    let wafflify::TransformError::Rejected { rejections, .. } = err else {
        panic!("expected rejection, got {err}");
    };
    assert_eq!(rejections[0].rule.name(), "intrinsic-after-pass");
}

/// Arena walker accepts exact `previous_top == previous_limit` across chunks and rejects
/// corrupted, cyclic, wrapping, or trailing-remainder arenas.
#[test]
fn arena_walker_exact_chunk_limit_and_corruption_checks() {
    let input = program(
        r#"(func $f (param i32) (result i32)
            (i32.add (local.get 0) (call $fork)))
          (func (export "_start") (call $log (call $f (i32.const 3))))"#,
    );
    let processed = process(&input, &ProcessOptions::default()).expect("process");
    let map = RewindMap::extract(&processed.bytes).expect("rewind map");
    let lazy_ord = map
        .closures
        .iter()
        .enumerate()
        .find_map(|(i, c)| matches!(c.kind, ClosureKind::Lazy).then_some(i as u32))
        .expect("lazy ordinal");
    let layout_id = map.closures[lazy_ord as usize]
        .layout_for_site(0)
        .expect("layout");
    let frame_bytes = map.layouts[layout_id as usize].record_bytes;
    let globals_bytes = map.globals_payload_bytes + record::TRAILER_BYTES;

    let write_u32 = |mem: &mut [u8], at: u32, val: u32| {
        mem[at as usize..at as usize + 4].copy_from_slice(&val.to_le_bytes());
    };

    // Build a valid 2-chunk arena where chunk 0 is filled to the EXACT limit
    // (`previous_top == previous_limit`) by one lazy frame record, and chunk 1 holds the
    // globals image record.
    let arena_base = 64u32;
    let chunk0 = arena_base + header::BYTES;
    let chunk0_cap = chunk::BYTES + frame_bytes;
    let chunk0_limit = chunk0 + chunk0_cap;
    let chunk1 = 4096u32;
    let chunk1_cap = chunk::BYTES + globals_bytes;
    let chunk1_top = chunk1 + chunk::BYTES + globals_bytes;
    let mut mem = vec![0u8; 8192];

    // Arena header
    write_u32(&mut mem, arena_base + header::MAGIC, abi::ARENA_MAGIC);
    write_u32(
        &mut mem,
        arena_base + header::ABI_REVISION,
        abi::ABI_REVISION,
    );
    write_u32(&mut mem, arena_base + header::GENERATION, 1);
    write_u32(&mut mem, arena_base + header::FIRST_CHUNK_BASE, chunk0);
    write_u32(
        &mut mem,
        arena_base + header::FIRST_CHUNK_CAPACITY,
        chunk0_cap,
    );
    write_u32(&mut mem, arena_base + header::TOP, chunk1_top);
    write_u32(&mut mem, arena_base + header::TOP_CHUNK_BASE, chunk1);

    // Chunk 0 header + 1 lazy frame filling chunk 0 to its exact limit!
    write_u32(&mut mem, chunk0 + chunk::CAPACITY, chunk0_cap);
    write_u32(
        &mut mem,
        chunk0_limit - record::TRAILER_BYTES + record::SITE_ID,
        0,
    );
    write_u32(
        &mut mem,
        chunk0_limit - record::TRAILER_BYTES + record::FUNCTION_ID,
        lazy_ord,
    );

    // Chunk 1 header (linking to chunk 0 with previous_top == previous_limit) + globals image.
    write_u32(&mut mem, chunk1 + chunk::PREVIOUS_BASE, chunk0);
    write_u32(&mut mem, chunk1 + chunk::PREVIOUS_TOP, chunk0_limit);
    write_u32(&mut mem, chunk1 + chunk::CAPACITY, chunk1_cap);
    write_u32(
        &mut mem,
        chunk1_top - record::TRAILER_BYTES + record::SITE_ID,
        map.globals_payload_bytes,
    );
    write_u32(
        &mut mem,
        chunk1_top - record::TRAILER_BYTES + record::FUNCTION_ID,
        record::GLOBALS_IMAGE_MARKER,
    );

    let walked = arena::walk(&mem, arena_base, &map).expect("exact-limit chunk walk succeeds");
    assert_eq!(walked.chunks_visited, 2);
    assert_eq!(walked.frames.len(), 1);
    assert_eq!(walked.lazy_ordinals, vec![lazy_ord]);

    // Corrupt 1: cycle in chunk links (chunk1 -> chunk1).
    let mut cyclic = mem.clone();
    write_u32(&mut cyclic, chunk1 + chunk::PREVIOUS_BASE, chunk1);
    write_u32(&mut cyclic, chunk1 + chunk::PREVIOUS_TOP, chunk1_top);
    assert!(arena::walk(&cyclic, arena_base, &map).is_err());

    // Corrupt 2: wrapping capacity (`base + capacity` overflows u32).
    let mut wrapping = mem.clone();
    write_u32(&mut wrapping, chunk1 + chunk::CAPACITY, u32::MAX);
    assert!(arena::walk(&wrapping, arena_base, &map).is_err());

    // Corrupt 3: out-of-range ordinal.
    let mut bad_ord = mem.clone();
    write_u32(
        &mut bad_ord,
        chunk0_limit - record::TRAILER_BYTES + record::FUNCTION_ID,
        9999,
    );
    assert!(arena::walk(&bad_ord, arena_base, &map).is_err());

    // Corrupt 4: previous_top past previous_limit by 4 bytes.
    let mut past_limit = mem.clone();
    write_u32(
        &mut past_limit,
        chunk1 + chunk::PREVIOUS_TOP,
        chunk0_limit + 4,
    );
    assert!(arena::walk(&past_limit, arena_base, &map).is_err());

    // Corrupt 5: wrong ABI revision in arena header.
    let mut bad_abi = mem.clone();
    write_u32(&mut bad_abi, arena_base + header::ABI_REVISION, 1);
    assert!(arena::walk(&bad_abi, arena_base, &map).is_err());

    // Corrupt 6: non-empty remainder in chunk 0 (capacity +4 bytes, top shifted +4).
    let mut remainder = mem.clone();
    write_u32(
        &mut remainder,
        arena_base + header::FIRST_CHUNK_CAPACITY,
        chunk0_cap + 4,
    );
    write_u32(&mut remainder, chunk0 + chunk::CAPACITY, chunk0_cap + 4);
    write_u32(
        &mut remainder,
        chunk1 + chunk::PREVIOUS_TOP,
        chunk0_limit + 4,
    );
    write_u32(
        &mut remainder,
        chunk0_limit + 4 - record::TRAILER_BYTES + record::SITE_ID,
        0,
    );
    write_u32(
        &mut remainder,
        chunk0_limit + 4 - record::TRAILER_BYTES + record::FUNCTION_ID,
        lazy_ord,
    );
    assert!(arena::walk(&remainder, arena_base, &map).is_err());
}

/// Forced `SolveBudget` fallback (`all_live == true`): when `liveness::solve` hits its work
/// budget, every original local is treated as live at every site and encoded in `rewind_map`;
/// companion synthesis honors `all_live` and round-trips identically without re-solving.
#[test]
fn all_live_budget_fallback_round_trips_through_companion() {
    let mut locals = String::new();
    let mut work = String::new();
    for i in 0..80 {
        locals.push_str(&format!("(local $v{i} i32) "));
        work.push_str(&format!(
            "(local.set $v{i} (i32.add (local.get $v{i}) (i32.const {i})))\n"
        ));
    }
    let body = format!(
        r#"(func $heavy (param $x i32) (result i32) {locals}
            (local $i i32)
            (loop $lp
              {work}
              (if (i32.eq (local.get $i) (i32.const 1))
                (then (local.set $x (i32.add (local.get $x) (call $fork)))))
              (local.set $i (i32.add (local.get $i) (i32.const 1)))
              (br_if $lp (i32.lt_u (local.get $i) (i32.const 3))))
            (i32.add (local.get $x) (local.get $v79)))
          (func (export "_start") (call $log (call $heavy (i32.const 5))))"#
    );
    let input = program(&body);
    let transformed =
        wafflify::transform::transform_with_budget(&input, &TransformOptions::default(), 0)
            .expect("transform with tiny budget");
    let map = RewindMap::extract(&transformed.bytes).expect("rewind map");
    let heavy = map
        .closures
        .iter()
        .find(|entry| entry.all_live)
        .expect("heavy function must fall back to all_live");
    assert_eq!(heavy.kind, ClosureKind::Lazy);
    let engines = oracle::engine();
    let expected = oracle::reference(&engines, &input);
    let comparison = oracle::compare(&engines, &input, &transformed.bytes, &expected)
        .unwrap_or_else(|mismatch| panic!("all_live mismatch: {mismatch:?}"));
    assert_eq!(comparison, Comparison::Matched { forks: 1 });
}

/// Passive-data `memory.init` inside a closure function triggers the eager escape
/// (since companion modules do not own passive data segments), while sibling closure functions
/// remain lazy.
#[test]
fn memory_init_and_data_drop_trigger_eager_escape() {
    let base = include_str!("fixtures/threaded.wat");
    let wat = base.replace(
        "(func $main (result i32)\n    call $fork)",
        "(func $eager_init (result i32)\n    (drop (call $fork))\n    (memory.init $tdata (i32.const 65600) (i32.const 0) (i32.const 8))\n    (i32.load8_u (i32.const 65600)))\n  (func $main (result i32)\n    (i32.add (call $eager_init) (call $fork)))",
    );
    let input = module(&wat);
    let processed = wafflify::process(
        &input,
        &ProcessOptions {
            interrupt: InterruptOptions {
                profile: Profile::Supervised,
                ..InterruptOptions::default()
            },
            ..ProcessOptions::default()
        },
    )
    .expect("process threaded with memory.init in closure");
    let map = RewindMap::extract(&processed.bytes).expect("rewind map");
    let eager = map
        .closures
        .iter()
        .filter(|entry| matches!(entry.kind, ClosureKind::Eager { .. }))
        .count();
    let lazy = map
        .closures
        .iter()
        .filter(|entry| matches!(entry.kind, ClosureKind::Lazy))
        .count();
    assert_eq!(eager, 1, "only $eager_init uses memory.init");
    assert!(lazy >= 4, "sibling closure functions remain lazy");
    let companion = synthesize_companion(
        &processed.bytes,
        TargetOrdinals::All,
        &SynthesisOptions::default(),
    )
    .expect("companion");
    assert_eq!(companion.ordinals.len(), lazy);
}

fn replace_rewind_map(wasm: &[u8], map: &RewindMap) -> Vec<u8> {
    use wasm_encoder::{CustomSection, Section};
    use wasmparser::{Parser, Payload};
    let mut out = wasm[..8].to_vec();
    for payload in Parser::new(0).parse_all(wasm) {
        let payload = payload.expect("valid wasm");
        match payload {
            Payload::Version { .. } | Payload::End(_) => {}
            Payload::CustomSection(reader) if reader.name() == abi::REWIND_MAP_SECTION => {}
            Payload::CustomSection(reader) => {
                CustomSection {
                    name: reader.name().into(),
                    data: reader.data().into(),
                }
                .append_to(&mut out);
            }
            _ => {
                if let Some((id, range)) = payload.as_section() {
                    let slice = &wasm[range.start as usize..range.end as usize];
                    out.push(id);
                    wasm_encoder::Encode::encode(&(slice.len() as u32), &mut out);
                    out.extend_from_slice(slice);
                }
            }
        }
    }
    CustomSection {
        name: abi::REWIND_MAP_SECTION.into(),
        data: map.encode().into(),
    }
    .append_to(&mut out);
    out
}

#[test]
fn rejects_mismatched_rewind_map_module_bindings() {
    let input = program(
        r#"(global $const_i32 i32 (i32.const 7))
          (global $mut_i32 (mut i32) (i32.const 1))
          (global $mut_i64 (mut i64) (i64.const 2))
          (func $f (result i32)
            (global.set $mut_i32 (i32.add (global.get $mut_i32) (global.get $const_i32)))
            (global.set $mut_i64 (i64.add (global.get $mut_i64) (i64.const 1)))
            (i32.add (call $fork) (global.get $mut_i32)))
          (func (export "_start") (call $log (call $f)))"#,
    );
    let processed = wafflify::process(&input, &ProcessOptions::default()).expect("process");
    let base_map = RewindMap::extract(&processed.bytes).expect("rewind map");
    let assert_rejected = |label: &str, mutate: &dyn Fn(&mut RewindMap)| {
        let mut tampered = base_map.clone();
        mutate(&mut tampered);
        let bytes = replace_rewind_map(&processed.bytes, &tampered);
        let err = synthesize_companion(&bytes, TargetOrdinals::All, &SynthesisOptions::default())
            .err()
            .unwrap_or_else(|| panic!("expected error for {label}"));
        assert!(!err.message.is_empty(), "{label}");
    };

    // 1. Mismatched rootWrapperFidx and rewindFidx.
    assert_rejected("wrong root_wrapper_fidx", &|m| {
        m.root_wrapper_fidx = m.rewind_fidx;
    });
    assert_rejected("wrong rewind_fidx", &|m| {
        m.rewind_fidx = m.root_wrapper_fidx;
    });

    // 2. Out-of-bounds pass global, wrong pass global mutability, duplicate pass global.
    assert_rejected("oob mode_global", &|m| {
        m.mode_global = 999;
    });
    assert_rejected("const mode_global", &|m| {
        m.mode_global = 0; // $const_i32 is immutable i32
    });
    assert_rejected("mut abi_global", &|m| {
        m.abi_global = m.mode_global;
    });
    assert_rejected("wrong type top_global", &|m| {
        m.top_global = 2; // $mut_i64
    });
    assert_rejected("duplicate pass global", &|m| {
        m.top_global = m.mode_global;
    });

    // 3. Saved global wrong type / immutable / out of range.
    assert_rejected("immutable saved global", &|m| {
        m.saved_globals[0].0 = 0; // $const_i32
    });
    assert_rejected("wrong type saved global", &|m| {
        m.saved_globals[0].0 = 2; // $mut_i64 declared as i32
        m.saved_globals[0].1 = wasmparser::ValType::I32;
    });

    // 4. Accessor slot global type mismatch and immutable setter target.
    assert_rejected("wrong-type accessor getter global", &|m| {
        m.accessors[0].get_globals = vec![2]; // $mut_i64 in i32 getter slot
    });
    assert_rejected("immutable accessor setter global", &|m| {
        m.accessors[0].set_globals = vec![0]; // $const_i32 in i32 setter slot
    });
    assert_rejected("mismatched accessor export fidx", &|m| {
        m.accessors[0].get_fidx = Some(m.rewind_fidx);
    });

    // 5. Threaded module with mismatched thread_roots.
    let threaded = wafflify::process(
        &module(include_str!("fixtures/threaded.wat")),
        &ProcessOptions {
            interrupt: InterruptOptions {
                profile: Profile::Supervised,
                ..InterruptOptions::default()
            },
            ..ProcessOptions::default()
        },
    )
    .expect("process threaded");
    let mut threaded_map = RewindMap::extract(&threaded.bytes).expect("threaded map");
    let [start_root, rewind_root] = threaded_map.thread_roots.expect("thread roots");
    threaded_map.thread_roots = Some([rewind_root, start_root]);
    let bad_threaded = replace_rewind_map(&threaded.bytes, &threaded_map);
    assert!(
        synthesize_companion(
            &bad_threaded,
            TargetOrdinals::All,
            &SynthesisOptions::default(),
        )
        .is_err(),
        "swapped thread_roots must fail binding validation"
    );
}

/// The function names of one name section, in its order.
fn function_names(section: wasmparser::NameSectionReader<'_>) -> Vec<&str> {
    let mut found = Vec::new();
    for subsection in section {
        if let wasmparser::Name::Function(names) = subsection.expect("subsection") {
            found.extend(names.into_iter().map(|naming| naming.expect("name").name));
        }
    }
    found
}

/// A name in a later section replaces an earlier one. A second name in the same list is out of
/// order, so it is not read.
#[test]
fn copies_carry_the_name_from_the_last_section() {
    use wasm_encoder::{NameMap, NameSection, Section};
    use wasmparser::KnownCustom;
    let mut named = process(
        &program(
            r#"(func $f (result i32) (call $fork))
              (func (export "_start") (call $log (call $f)))"#,
        ),
        &ProcessOptions::default(),
    )
    .expect("process")
    .bytes;
    let map = RewindMap::extract(&named).expect("rewind map");
    let copied = map
        .closures
        .iter()
        .find(|entry| entry.kind == ClosureKind::Lazy)
        .expect("a copied function")
        .final_func_idx;
    for names in [["first", "second"], ["third", "fourth"]] {
        let mut functions = NameMap::new();
        for name in names {
            functions.append(copied, name);
        }
        let mut section = NameSection::new();
        section.functions(&functions);
        section.append_to(&mut named);
    }

    let companion = synthesize_companion(&named, TargetOrdinals::All, &SynthesisOptions::default())
        .expect("companion");
    let mut found = Vec::new();
    for payload in Parser::new(0).parse_all(&companion.bytes) {
        let Payload::CustomSection(section) = payload.expect("parse") else {
            continue;
        };
        let KnownCustom::Name(subsections) = section.as_known() else {
            continue;
        };
        found.extend(function_names(subsections));
    }
    let wanted = format!("third{}", wafflify::runtime::REWIND_COPY_SUFFIX);
    assert_eq!(found, [wanted]);
}

/// `ref.as_non_null` is valid under the features the input is read with, but belongs to a proposal
/// Wafflify does not admit. Every build has to refuse a companion that copies it, and says so where
/// it notices.
#[test]
fn refuses_a_companion_with_an_operator_of_an_unadmitted_proposal() {
    const REF_NULL_FUNC: u8 = 0x70;
    const NOP: u8 = 0x01;
    const DROP: u8 = 0x1a;
    const REF_AS_NON_NULL: u8 = 0xd4;
    let input = program(
        r#"(func $f (result i32)
            ref.null func
            nop
            drop
            (call $fork))
          (func (export "_start") (call $log (call $f)))"#,
    );
    let prepared = process(&input, &ProcessOptions::default())
        .expect("process")
        .bytes;
    let synthesize = |bytes: &[u8]| {
        synthesize_companion(bytes, TargetOrdinals::All, &SynthesisOptions::default())
    };
    synthesize(&prepared).expect("companion of the unchanged program");

    let mut changed = prepared;
    let places: Vec<usize> = changed
        .windows(3)
        .enumerate()
        .filter(|(_, bytes)| *bytes == [REF_NULL_FUNC, NOP, DROP])
        .map(|(at, _)| at + 1)
        .collect();
    assert!(
        !places.is_empty(),
        "the prepared program keeps the operator"
    );
    for at in places {
        changed[at] = REF_AS_NON_NULL;
    }
    wasmparser::Validator::new_with_features(wasmparser::WasmFeatures::all())
        .validate_all(&changed)
        .expect("valid with every proposal");
    let error = synthesize(&changed).err().expect("a refused companion");
    // The page's build stops earlier: it has no encoding for the operator.
    let refusal = if cfg!(feature = "full-checks") {
        "companion instrumentation failed: Cannot instrument WebAssembly: \
         original module is not valid WebAssembly: "
    } else {
        "failed to re-encode stripped operator"
    };
    assert!(error.message.starts_with(refusal), "{}", error.message);
}

/// The two files of copies that a program build writes have every copy once, and nothing else.
#[test]
fn two_companions_have_each_copy_once() {
    let input = module(include_str!("fixtures/threaded.wat"));
    let mut options = ProcessOptions::default();
    options.interrupt.profile = Profile::Supervised;
    let program = process(&input, &options).expect("process").bytes;
    let made = |targets| {
        wafflify::lazy::synthesize_companion(&program, targets, &SynthesisOptions::default())
    };
    let all = made(TargetOrdinals::All).expect("all copies");
    let (first, others) = all.ordinals.split_at(1);
    let usual = made(TargetOrdinals::Subset(first)).expect("the usual copies");
    let rest = made(TargetOrdinals::Except(first)).expect("all others");
    assert_eq!(usual.ordinals, first);
    assert_eq!(rest.ordinals, others);
    assert_eq!(
        made(TargetOrdinals::Except(&[])).expect("all").bytes,
        all.bytes
    );

    let unknown = [u32::MAX];
    for targets in [
        TargetOrdinals::Subset(&unknown),
        TargetOrdinals::Except(&unknown),
    ] {
        let error = made(targets).err().expect("no such function");
        assert!(error.to_string().contains("out of range"), "{error}");
    }
}
