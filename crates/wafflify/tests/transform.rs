//! Conformance tests for the fork transform: each construct round-trips through capture and
//! rewind, on the same instance and on a fresh one, under every lever combination.

mod common;
mod oracle;

use common::{SUSPEND, module, operators, program};
use oracle::{End, assert_bodies_fit, round_trip, synthesize_companion};
use wafflify::lazy::{SynthesisOptions, TargetOrdinals};
use wafflify::{
    OPTIMIZING_TIER_MAX_BODY_BYTES, OUTLINE_ABOVE, SPLIT_COPIES_ABOVE, TransformError,
    TransformOptions, transform,
};

/// Round-trips a program and checks it returned normally after `forks` captures.
fn check(body: &str, forks: u32) {
    let (expected, actual_forks) = round_trip(&program(body));
    assert!(
        matches!(expected.end, End::Returned(_)),
        "reference run ended with {:?}",
        expected.end
    );
    assert_eq!(actual_forks, forks, "captures");
}

fn rejected(body: &str) -> Vec<&'static str> {
    rejected_module(&program(body))
}

fn rejected_module(wasm: &[u8]) -> Vec<&'static str> {
    match transform(wasm, &TransformOptions::default()) {
        Err(TransformError::Rejected { rejections, .. }) => rejections
            .iter()
            .map(|rejection| rejection.rule.name())
            .collect(),
        Err(error) => panic!("expected a rejection, got {error}"),
        Ok(_) => panic!("expected a rejection, the transform succeeded"),
    }
}

#[test]
fn locals_of_every_type_survive() {
    check(
        r#"(func (export "_start")
            (local $a i32) (local $b i64) (local $c f32) (local $d f64) (local $e v128)
            (local.set $a (i32.const 11))
            (local.set $b (i64.const 0x1122334455))
            (local.set $c (f32.const 1.5))
            (local.set $d (f64.const -2.25))
            (local.set $e (v128.const i32x4 1 2 3 4))
            (call $log (call $fork))
            (call $log (local.get $a))
            (call $log64 (local.get $b))
            (call $logf64 (f64.promote_f32 (local.get $c)))
            (call $logf64 (local.get $d))
            (call $log (i32x4.extract_lane 3 (local.get $e))))"#,
        1,
    );
}

/// A function with funcref, externref and exnref locals, multi-value results with a `v128`,
/// entered through `call_indirect`, with a site inside a `try_table` whose `catch_all_ref` takes
/// the exception. A record can't hold a reference, so the references are set and read on either
/// side of the site; every split and outlined body still takes and returns them as values.
#[test]
fn reference_locals_in_a_split_function() {
    let input = program(
        r#"(type $work_type (func (param i32) (result i32 v128 f64)))
          (table $functions 1 funcref)
          (elem (table $functions) (i32.const 0) func $work)
          (tag $t)
          (func $work (param $n i32) (result i32 v128 f64)
            (local $f funcref) (local $r externref) (local $e exnref) (local $k i32)
            (local.set $f (ref.func $work))
            (local.set $r (ref.null extern))
            (call $log (ref.is_null (local.get $f)))
            (call $log (ref.is_null (local.get $r)))
            (local.set $e
              (block $caught (result exnref)
                (try_table (catch_all_ref $caught)
                  (local.set $k (call $fork))
                  (call $log (local.get $k))
                  (if (local.get $n) (then (throw $t))))
                (ref.null exn)))
            (call $log (ref.is_null (local.get $e)))
            (local.set $f (ref.null func))
            (call $log (ref.is_null (local.get $f)))
            (i32.add (local.get $k) (i32.const 7))
            (v128.const i32x4 1 2 3 4)
            (f64.const 2.5))
          (func (export "_start") (local $lanes v128)
            (call $logf64
              (call_indirect $functions (type $work_type) (i32.const 1) (i32.const 0)))
            (local.set $lanes)
            (call $log)
            (call $log (i32x4.extract_lane 3 (local.get $lanes))))"#,
    );
    let split = TransformOptions {
        split_copies_above: 0,
        ..TransformOptions::default()
    };
    let output = transform(&input, &split).expect("transform");
    let companion = synthesize_companion(
        &output.bytes,
        TargetOrdinals::All,
        &SynthesisOptions {
            split_copies_above: 0,
            outline_above: OUTLINE_ABOVE,
        },
    )
    .expect("companion");
    assert!(companion.split_copies > 0, "every lazy copy is split");
    let (expected, forks) = round_trip(&input);
    assert!(
        matches!(expected.end, End::Returned(_)),
        "reference run ended with {:?}",
        expected.end
    );
    assert_eq!(forks, 1);
}

#[test]
fn loop_and_if_arms() {
    check(
        r#"(func $f (param $n i32) (result i32) (local $x i32)
            (local.set $x (i32.mul (local.get $n) (i32.const 3)))
            (block $b
              (loop $l
                (br_if $b (i32.eqz (local.get $n)))
                (local.set $n (i32.sub (local.get $n) (i32.const 1)))
                (if (i32.and (local.get $n) (i32.const 1))
                  (then (call $log (i32.add (i32.const 100) (call $fork))))
                  (else (call $log (i32.add (local.get $n) (call $fork)))))
                (br $l)))
            (i32.add (local.get $x) (local.get $n)))
          (func (export "_start") (call $log (call $f (i32.const 5))))"#,
        5,
    );
}

/// After a rewind, every frame on the captured stack runs on in its rewind copy. A second fork
/// taken while those frames are copies, at a different site with different live values, has to
/// capture the copies' frames and rewind into them again.
#[test]
fn second_fork_from_a_rewind_copy() {
    check(
        r#"(func $mid (param $k i32) (result i32) (local $y i64)
            (local.set $y (i64.extend_i32_u (i32.mul (local.get $k) (i32.const 7))))
            (call $log (call $fork))
            (call $log64 (local.get $y))
            (i32.add (local.get $k) (i32.const 1)))
          (func $outer (result i32) (local $a i32) (local $b f64)
            (local.set $a (call $mid (i32.const 3)))
            (local.set $b (f64.convert_i32_s (local.get $a)))
            (call $log (local.get $a))
            (local.set $a (i32.add (local.get $a) (call $mid (local.get $a))))
            (call $logf64 (local.get $b))
            (call $log (i32.add (local.get $a) (call $fork)))
            (local.get $a))
          (func (export "_start") (call $log (call $outer)))"#,
        3,
    );
}

#[test]
fn switch_lowered_to_br_table() {
    check(
        r#"(func $step (param $k i32) (result i32) (local $acc i32)
            (block $exit
              (block $c2
                (block $c1
                  (block $c0
                    (br_table $c0 $c1 $c2 $exit (local.get $k)))
                  (local.set $acc (i32.add (i32.const 10) (call $fork)))
                  (br $exit))
                (local.set $acc (i32.mul (call $fork) (i32.const 20)))
                (br $exit))
              (local.set $acc (i32.const 30))
              (drop (call $fork))
              (local.set $acc (i32.add (local.get $acc) (call $fork))))
            (local.get $acc))
          (func (export "_start") (local $i i32)
            (loop $l
              (call $log (call $step (local.get $i)))
              (local.set $i (i32.add (local.get $i) (i32.const 1)))
              (br_if $l (i32.lt_u (local.get $i) (i32.const 4)))))"#,
        4,
    );
}

#[test]
fn switch_at_the_top_of_a_loop() {
    check(
        r#"(func (export "_start") (local $i i32) (local $acc i64)
            (loop $l
              (block $next
                (block $odd
                  (block $even
                    (br_table $even $odd (i32.and (local.get $i) (i32.const 1))))
                  (local.set $acc (i64.add (local.get $acc) (i64.extend_i32_u (call $fork))))
                  (br $next))
                (local.set $acc (i64.mul (local.get $acc) (i64.const 3))))
              (local.set $i (i32.add (local.get $i) (i32.const 1)))
              (br_if $l (i32.lt_u (local.get $i) (i32.const 6))))
            (call $log64 (local.get $acc)))"#,
        3,
    );
}

#[test]
fn values_beneath_a_site() {
    check(
        r#"(func $add3 (param i32 i32 i32) (result i32)
            (i32.add (call $fork) (i32.add (local.get 0) (i32.add (local.get 1) (local.get 2)))))
          (func (export "_start") (local $x i32)
            (local.set $x (i32.const 7))
            (call $log (i32.add (i32.const 1000) (call $add3 (i32.const 1) (local.get $x) (i32.const 3))))
            (call $log64 (i64.add (i64.const 5) (i64.extend_i32_u (call $fork))))
            (call $logf64 (f64.add (f64.const 1.5) (f64.convert_i32_s (call $fork))))
            (call $log (i32.sub
              (i32.mul (i32.const 9) (local.get $x))
              (i32.add (call $fork) (call $add3 (local.get $x) (local.get $x) (call $fork))))))"#,
        6,
    );
}

#[test]
fn constructs_in_operand_position() {
    check(
        r#"(func (export "_start") (local $c i32) (local $i i32)
            (local.set $c (i32.const 1))
            (call $log (i32.add (i32.const 5) (block (result i32) (call $fork))))
            (call $log (i32.add (i32.const 6)
              (if (result i32) (local.get $c) (then (call $fork)) (else (i32.const 0)))))
            (call $log (i32.add (i32.const 7)
              (if (result i32) (i32.eqz (local.get $c)) (then (i32.const 0)) (else (call $fork)))))
            (call $log (i32.add (i32.const 8)
              (loop $l (result i32)
                (local.set $i (i32.add (local.get $i) (i32.const 1)))
                (br_if $l (i32.lt_u (local.get $i) (i32.const 3)))
                (i32.add (local.get $i) (call $fork))))))"#,
        4,
    );
}

#[test]
fn construct_parameters() {
    check(
        r#"(type $p1 (func (param i32) (result i32)))
          (type $p2 (func (param i32 i64) (result i64)))
          (func (export "_start") (local $c i32) (local $t i64)
            (local.set $c (i32.const 1))
            i32.const 3
            block (type $p1)
              call $fork
              i32.add
            end
            call $log
            i32.const 4
            i64.const 40
            block (type $p2)
              call $fork
              i64.extend_i32_u
              i64.add
              local.set $t
              i64.extend_i32_u
              local.get $t
              i64.add
            end
            call $log64
            i32.const 5
            local.get $c
            if (type $p1)
              call $fork
              i32.add
            else
              call $fork
              i32.sub
            end
            call $log
            i32.const 9
            local.get $c
            if (type $p1)
              call $fork
              i32.mul
            end
            call $log)"#,
        4,
    );
}

#[test]
fn multi_value_site() {
    check(
        r#"(func $pair (result i32 i64) (call $fork) (i64.const 77))
          (func (export "_start") (local $a i32) (local $b i64)
            (call $log (i32.const 1))
            (call $pair)
            (local.set $b)
            (local.set $a)
            (call $log (local.get $a))
            (call $log64 (local.get $b))
            i64.const 3
            call $pair
            local.set $b
            drop
            local.get $b
            i64.add
            call $log64)"#,
        2,
    );
}

#[test]
fn indirect_sites() {
    check(
        r#"(type $unary (func (param i32) (result i32)))
          (type $nullary (func (result i32)))
          (table 4 funcref)
          (elem (i32.const 0) $a $b $c $d)
          (func $a (param i32) (result i32) (i32.add (local.get 0) (call $fork)))
          (func $b (param i32) (result i32) (i32.mul (local.get 0) (i32.const 2)))
          (func $c (param i32) (result i32) (i32.sub (call $fork) (local.get 0)))
          (func $d (result i32) (i32.const 99))
          (func (export "_start") (local $i i32)
            (loop $l
              (call $log (i32.add (i32.const 50)
                (call_indirect (type $unary) (local.get $i) (local.get $i))))
              (local.set $i (i32.add (local.get $i) (i32.const 1)))
              (br_if $l (i32.lt_u (local.get $i) (i32.const 3))))
            (call $log (call_indirect (type $nullary) (i32.const 3))))"#,
        2,
    );
}

#[test]
fn globals_image() {
    check(
        r#"(global $a (mut i32) (i32.const 1))
          (global $b (mut i64) (i64.const 2))
          (global $c (mut f32) (f32.const 3))
          (global $d (mut f64) (f64.const 4))
          (global $e (mut v128) (v128.const i64x2 5 6))
          (global $k i32 (i32.const 8))
          (func (export "_start")
            (global.set $a (i32.const 10))
            (global.set $b (i64.const 20))
            (global.set $c (f32.const 30.5))
            (global.set $d (f64.const 40.25))
            (global.set $e (v128.const i64x2 50 60))
            (call $log (call $fork))
            (call $log (global.get $a))
            (call $log64 (global.get $b))
            (call $logf64 (f64.promote_f32 (global.get $c)))
            (call $logf64 (global.get $d))
            (call $log64 (i64x2.extract_lane 1 (global.get $e)))
            (call $log (global.get $k)))"#,
        1,
    );
}

#[test]
fn deep_stack_grows_the_arena_and_reuses_chunks() {
    check(
        r#"(func $deep (param $n i32) (result i64) (local $a i64) (local $b i64) (local $c f64)
            (local.set $a (i64.extend_i32_u (local.get $n)))
            (local.set $b (i64.mul (local.get $a) (i64.const 7)))
            (local.set $c (f64.convert_i32_u (local.get $n)))
            (if (result i64) (i32.eqz (local.get $n))
              (then (i64.extend_i32_u (call $fork_small)))
              (else (i64.add (call $deep (i32.sub (local.get $n) (i32.const 1)))
                (i64.add (i64.add (local.get $a) (local.get $b)) (i64.trunc_f64_u (local.get $c)))))))
          (func (export "_start")
            (call $log64 (call $deep (i32.const 40)))
            (call $log64 (call $deep (i32.const 60)))
            (call $log64 (call $deep (i32.const 30))))"#,
        3,
    );
}

#[test]
fn try_table_around_a_site() {
    check(
        r#"(tag $t (param i32))
          (func $thrower (param i32) (if (local.get 0) (then (throw $t (i32.const 42)))))
          (func $g (param $x i32) (result i32)
            (block $h (result i32)
              (try_table (catch $t $h)
                (call $log (call $fork))
                (call $thrower (local.get $x)))
              (return (i32.const 1)))
            (i32.add (i32.const 1000)))
          (func $all (param $x i32) (result i32)
            (block $h
              (try_table (catch_all $h)
                (call $log (call $fork))
                (call $thrower (local.get $x)))
              (return (i32.const 2)))
            (i32.const 3))
          (func (export "_start")
            (call $log (call $g (i32.const 0)))
            (call $log (call $g (i32.const 1)))
            (call $log (call $all (i32.const 1)))
            (call $log (block $outer (result i32)
              (try_table (result i32) (catch $t $outer)
                (call $log (call $fork))
                (call $thrower (i32.const 1))
                (i32.const 5)))))"#,
        4,
    );
}

#[test]
fn site_in_dead_code_is_left_alone() {
    check(
        r#"(func (export "_start") (local $x i32)
            (local.set $x (i32.const 4))
            (block $b
              (call $log (call $fork))
              (br $b)
              (drop (call $fork)))
            (call $log (local.get $x)))"#,
        1,
    );
}

/// Model a pthread entry with the existing private-memory root. The two setup loads
/// must not run again after the caller has reused the argument block.
#[test]
fn rewind_keeps_entry_arguments_and_skips_stack_and_tls_setup() {
    let input = program(
        r#"(global $sp (mut i32) (i32.const 0))
          (global $tls (mut i32) (i32.const 0))
          (data (i32.const 64) "\10\00\00\00\20\00\00\00")
          (func (export "_start") (param $tid i32) (param $arg i32)
            (global.set $sp (i32.load (local.get $arg)))
            (global.set $tls (i32.load offset=4 (local.get $arg)))
            (call $log (local.get $tid))
            (i64.store (local.get $arg) (i64.const 0))
            (drop (call $fork))
            (call $log (global.get $sp))
            (call $log (global.get $tls))
            (call $log (local.get $tid))
            (call $log (local.get $arg)))"#,
    );
    let (result, captures) = oracle::round_trip_with_args(&input, Some(&[7, 64]));
    assert_eq!(captures, 1);
    assert_eq!(result.end, End::Returned(Vec::new()));
    assert_eq!(
        result.logs,
        ["i32 7", "i32 16", "i32 32", "i32 7", "i32 64"]
    );
}

#[test]
fn root_with_results() {
    let (expected, forks) = round_trip(&program(
        r#"(global $g (mut i32) (i32.const 0))
          (func (export "_start") (result i32 i64)
            (global.set $g (i32.const 5))
            (i32.add (global.get $g) (call $fork))
            (i64.const 9))"#,
    ));
    assert_eq!(forks, 1);
    assert_eq!(
        expected.end,
        End::Returned(vec![String::from("i32 6"), String::from("i64 9")])
    );
}

#[test]
fn rejects_what_routing_cannot_reach() {
    let catch_into_loop = rejected(
        r#"(tag $t)
          (func (export "_start")
            (loop $l
              (call $log (call $fork))
              (try_table (catch $t $l) (nop))))"#,
    );
    assert_eq!(catch_into_loop, ["unroutable"]);
    let loop_parameters = rejected(
        r#"(type $p (func (param i32) (result i32)))
          (func (export "_start")
            (call $log (i32.const 1)
              (loop (type $p) (i32.add (call $fork)))))"#,
    );
    assert_eq!(loop_parameters, ["unroutable"]);
}

#[test]
fn rejects_modules_without_what_the_pass_needs() {
    let no_memory = module(&format!(
        r#"(module {SUSPEND}
            (func (export "_start") (drop (call $suspend (i32.const 0) (i32.const 0)))))"#
    ));
    assert_eq!(rejected_module(&no_memory), ["no-memory"]);
    let no_root = module(&format!(
        r#"(module {SUSPEND} (memory 1)
            (func (export "main") (drop (call $suspend (i32.const 0) (i32.const 0)))))"#
    ));
    assert_eq!(rejected_module(&no_root), ["missing-root"]);
}

/// Functions outside the closure go through the same local checks as the report's admission.
#[test]
fn rejects_a_typed_reference_local_outside_the_closure() {
    let wat = format!(
        r#"(module {SUSPEND} (memory 1) (type $t (func))
            (func (local (ref null $t)))
            (func (export "_start") (drop (call $suspend (i32.const 0) (i32.const 0)))))"#
    );
    assert_eq!(rejected_module(&module(&wat)), ["gc"]);
    assert_eq!(common::rules(&wat), ["gc"]);
}

/// The leaf replaces the import, so the import may only be called directly. Every other way to
/// reach it would leave a table entry, a global or an export pointing at a removed function.
#[test]
fn rejects_suspend_used_other_than_by_a_call() {
    let uses = [
        "(table 1 funcref) (elem (i32.const 0) $suspend)",
        "(table 1 funcref (ref.func $suspend))",
        "(global funcref (ref.func $suspend))",
        r#"(export "suspend" (func $suspend))"#,
        "(elem declare func $suspend) (func (drop (ref.func $suspend)))",
    ];
    for used in uses {
        let wasm = module(&format!(
            r#"(module {SUSPEND} (memory 1) {used}
                (func (export "_start") (drop (call $suspend (i32.const 0) (i32.const 64)))))"#
        ));
        assert_eq!(rejected_module(&wasm), ["suspend-referenced"], "{used}");
    }
}

#[test]
fn without_suspend_there_is_nothing_to_do() {
    let plain = module(r#"(module (memory 1) (func (export "_start")))"#);
    assert!(matches!(
        transform(&plain, &TransformOptions::default()),
        Err(TransformError::NoSuspend)
    ));
}

fn export_indices(bytes: &[u8]) -> std::collections::BTreeMap<&str, u32> {
    wasmparser::Parser::new(0)
        .parse_all(bytes)
        .find_map(|payload| match payload.expect("parse output") {
            wasmparser::Payload::ExportSection(reader) => Some(reader),
            _ => None,
        })
        .expect("output exports")
        .into_iter()
        .map(|export| {
            let export = export.expect("valid export");
            (export.name, export.index)
        })
        .collect()
}

#[test]
fn only_the_command_export_uses_the_root_wrapper() {
    // The thread-shaped export is an ordinary function in this private-memory module.
    let body = r#"(func (export "wasi_thread_start") (param i32 i32))
        (func (export "alias") (export "_start") (call $log (call $fork)))"#;
    check(body, 1);

    let input = program(body);
    let original = export_indices(&input);
    let output = transform(&input, &TransformOptions::default()).expect("transform");
    let exports = export_indices(&output.bytes);
    for name in ["alias", "wasi_thread_start"] {
        let index = exports[name];
        assert!(
            index < output.stats.copy_base,
            "{name} must name an original body"
        );
        assert_eq!(output.functions.source(index), Some(original[name]));
    }
    assert_eq!(output.functions.source(exports["_start"]), None);
}

#[test]
fn output_has_no_intrinsic_and_exports_the_abi() {
    let output = transform(
        &program(r#"(func (export "_start") (call $log (call $fork)))"#),
        &TransformOptions::default(),
    )
    .expect("transform");
    let exports = export_indices(&output.bytes);
    for name in [
        "memory",
        "_start",
        "__wafflify_state",
        "__wafflify_arena",
        "__wafflify_rewind",
        "__wafflify_abi",
    ] {
        assert!(exports.contains_key(name), "{name} in {exports:?}");
    }
}

/// Splits a normal body into the code that is not a capture, and the captures: each
/// `global.get; if … end` the pass added, without its `global.get`, `if` and `end`.
fn without_captures(body: &[String]) -> (Vec<String>, Vec<Vec<String>>) {
    let (mut rest, mut captures) = (Vec::new(), Vec::new());
    let mut position = 0;
    while position < body.len() {
        let opens = body[position].starts_with("GlobalGet")
            && body
                .get(position + 1)
                .is_some_and(|next| next.starts_with("If"));
        if !opens {
            rest.push(body[position].clone());
            position += 1;
            continue;
        }
        let end = position
            + 2
            + body[position + 2..]
                .iter()
                .position(|operator| operator == "End")
                .expect("capture end");
        captures.push(body[position + 2..end].to_vec());
        position = end + 1;
    }
    (rest, captures)
}

/// Shape A, per-site form: a normal body is its input body with one capture after each site,
/// and nothing else. The capture passes the site, the locals live after it and the function ID
/// to a save helper, returns typed zeros, and has no nested control. There is no entry check, so
/// a body without a mode test before its first site never reads the mode on entry. (The compact
/// form is in `compact.rs`.)
#[test]
fn normal_bodies_add_only_a_capture_after_each_site() {
    let input = program(
        r#"(func (export "_start") (local $x i32) (local $y i64)
            (local.set $x (i32.const 3))
            (local.set $y (i64.const 9))
            (call $log (call $fork))
            (call $log64 (local.get $y))
            (call $log (call $fork))
            (call $log (local.get $x)))"#,
    );
    // Imports: suspend, log, log64, logf64; then $fork, $fork_small and `_start`, which the
    // output moves down one when it drops the suspend import.
    let (start, fork) = (6, 4);
    let per_site = TransformOptions {
        compact_captures_up_to: 0,
        ..TransformOptions::default()
    };
    let output = transform(&input, &per_site).expect("transform");
    let shifted = |operator: &String| match operator.strip_prefix("Call { function_index: ") {
        Some(index) => {
            let index: u32 = index.trim_end_matches(" }").parse().expect("index");
            format!("Call {{ function_index: {} }}", index - 1)
        }
        None => operator.clone(),
    };
    let original: Vec<String> = operators(&input, start).iter().map(shifted).collect();
    let (rest, captures) = without_captures(&operators(&output.bytes, start - 1));
    assert_eq!(
        rest, original,
        "the normal body changed outside its captures"
    );
    assert_eq!(captures.len(), 2, "one capture per site");
    for (site, capture) in captures.iter().enumerate() {
        assert_eq!(capture[0], format!("I32Const {{ value: {site} }}"));
        assert!(
            capture
                .iter()
                .all(|op| !op.starts_with("Block") && !op.starts_with("If"))
        );
        let saved: Vec<&String> = capture[1..capture.len() - 3].iter().collect();
        assert!(
            saved.iter().all(|op| op.starts_with("LocalGet")),
            "{capture:?}"
        );
        assert!(
            capture[capture.len() - 2].starts_with("Call"),
            "{capture:?}"
        );
        assert_eq!(capture[capture.len() - 1], "Return");
    }
    // After the first site, $x and $y are live; after the second, only $x.
    assert_eq!(captures[0].len(), 1 + 2 + 1 + 1 + 1);
    assert_eq!(captures[1].len(), 1 + 1 + 1 + 1 + 1);
    let (rest, captures) = without_captures(&operators(&output.bytes, fork - 1));
    assert_eq!(captures.len(), 1);
    assert!(
        rest.iter()
            .all(|operator| !operator.starts_with("GlobalGet")),
        "no entry check: {rest:?}"
    );
}

/// Only normal-path mode tests are hinted not taken (`if` in per-site bodies and normal-outlined
/// regions, `br_if` in compact bodies). Rewind copies, split prologues, resume bodies and
/// rewind-outlined regions carry zero hints, zero-hint functions are omitted from
/// `metadata.code.branch_hint`, and an input's own hints are replaced.
#[test]
fn mode_tests_are_hinted_not_taken() {
    let input = program(
        r#"(func (export "_start") (local i32)
            (loop $again
                (call $log (call $fork))
                (local.set 0 (i32.add (local.get 0) (i32.const 1)))
                (br_if $again (i32.lt_u (local.get 0) (i32.const 3)))))
          (func $compact
            (call $log (call $fork))
            (call $log (call $fork)))
          (func $hinted (param i32)
            local.get 0
            (@metadata.code.branch_hint "\01") if
              (call $log (call $fork))
            end)"#,
    );
    assert_eq!(hinted_instructions(&input).len(), 1);
    let split = TransformOptions {
        split_copies_above: 0,
        ..TransformOptions::default()
    };
    let outlined = TransformOptions {
        split_copies_above: 0,
        outline_above: 0,
        ..TransformOptions::default()
    };
    for options in [TransformOptions::default(), split, outlined] {
        let output = transform(&input, &options).expect("transform");
        assert!(output.stats.branch_hints > 0);
        let entries = branch_hint_entries(&output.bytes);
        assert!(
            entries.iter().all(|(_, count)| *count > 0),
            "empty hint entries in {entries:?}"
        );
        let hinted = hinted_instructions(&output.bytes);
        assert_eq!(hinted.len(), output.stats.branch_hints as usize);
        for (function, offset, taken, instruction) in hinted {
            assert!(
                !output.stats.is_rewind_function(function),
                "rewind function {function} must not carry branch hints"
            );
            assert!(!taken, "function {function} offset {offset} hinted taken");
            assert!(
                matches!(instruction, "if" | "br_if"),
                "function {function} offset {offset} pointed at {instruction}"
            );
        }
    }
}

/// Every `(function, hint_count)` record in `metadata.code.branch_hint`.
fn branch_hint_entries(wasm: &[u8]) -> Vec<(u32, usize)> {
    use wasmparser::{KnownCustom, Payload};
    let mut entries = Vec::new();
    for payload in wasmparser::Parser::new(0).parse_all(wasm) {
        let Payload::CustomSection(reader) = payload.expect("parse") else {
            continue;
        };
        let KnownCustom::BranchHints(section) = reader.as_known() else {
            continue;
        };
        for function in section {
            let function = function.expect("hinted function");
            entries.push((function.func, function.hints.count() as usize));
        }
    }
    entries
}

/// Each branch hint as (function, offset, taken, the hinted instruction's name).
fn hinted_instructions(wasm: &[u8]) -> Vec<(u32, u32, bool, &'static str)> {
    use wasmparser::{KnownCustom, Operator, Payload};
    let mut imported = 0;
    let mut bodies = Vec::new();
    let mut hints = Vec::new();
    for payload in wasmparser::Parser::new(0).parse_all(wasm) {
        match payload.expect("parse") {
            Payload::ImportSection(reader) => {
                imported += reader
                    .into_imports()
                    .filter(|import| {
                        matches!(
                            import.as_ref().expect("import").ty,
                            wasmparser::TypeRef::Func(_)
                        )
                    })
                    .count() as u32;
            }
            Payload::CodeSectionEntry(body) => bodies.push(body),
            Payload::CustomSection(reader) => {
                let KnownCustom::BranchHints(section) = reader.as_known() else {
                    continue;
                };
                for function in section {
                    let function = function.expect("hinted function");
                    for hint in function.hints {
                        let hint = hint.expect("hint");
                        hints.push((function.func, hint.func_offset, hint.taken));
                    }
                }
            }
            _ => {}
        }
    }
    hints
        .into_iter()
        .map(|(function, offset, taken)| {
            let body = &bodies[(function - imported) as usize];
            let start = body.range().start;
            let mut reader = body.get_operators_reader().expect("operators");
            let mut name = "none";
            while !reader.eof() {
                let (operator, position) = reader.read_with_offset().expect("operator");
                if position - start != u64::from(offset) {
                    continue;
                }
                name = match operator {
                    Operator::If { .. } => "if",
                    Operator::BrIf { .. } => "br_if",
                    _ => "other",
                };
                break;
            }
            (function, offset, taken, name)
        })
        .collect()
}

/// Every `BrTable` in defined function `index` as `(targets, default, outer_trap_depth)`, along
/// with whether closing the outermost block immediately reaches `Unreachable`.
fn function_br_tables(wasm: &[u8], index: u32) -> (bool, Vec<(Vec<u32>, u32, u32)>) {
    use wasmparser::{Payload, TypeRef};
    let mut imported = 0u32;
    let mut defined = 0u32;
    for payload in wasmparser::Parser::new(0).parse_all(wasm) {
        match payload.expect("parse") {
            Payload::ImportSection(reader) => {
                imported += reader
                    .into_imports()
                    .filter(|i| matches!(i.as_ref().expect("import").ty, TypeRef::Func(_)))
                    .count() as u32;
            }
            Payload::CodeSectionEntry(body) => {
                if imported + defined == index {
                    return scan_body_br_tables(&body);
                }
                defined += 1;
            }
            _ => {}
        }
    }
    panic!("no function {index}");
}

fn scan_body_br_tables(body: &wasmparser::FunctionBody<'_>) -> (bool, Vec<(Vec<u32>, u32, u32)>) {
    use wasmparser::Operator;
    let mut nesting = 0u32;
    let mut closed_outer = false;
    let mut has_outer_trap = false;
    let mut tables = Vec::new();
    for op in body.get_operators_reader().expect("operators") {
        let op = op.expect("operator");
        if closed_outer {
            has_outer_trap = matches!(op, Operator::Unreachable);
            closed_outer = false;
        }
        match op {
            Operator::Block { .. }
            | Operator::Loop { .. }
            | Operator::If { .. }
            | Operator::TryTable { .. } => nesting += 1,
            Operator::End => {
                if nesting == 1 {
                    closed_outer = true;
                }
                nesting = nesting.saturating_sub(1);
            }
            Operator::BrTable { targets } => {
                let entries = targets
                    .targets()
                    .map(|target| target.expect("br_table target"))
                    .collect();
                tables.push((entries, targets.default(), nesting.saturating_sub(1)));
            }
            _ => {}
        }
    }
    (has_outer_trap, tables)
}

/// Uniform nonempty gap-free compiler `route()` checks collapse to direct `br`, while multi-target
/// routes, `entry_restore` (including single-group restores), and guest `br_table` instructions
/// keep their `br_table` with their exact trap or guest default targets.
#[test]
fn uniform_compiler_routes_collapse_while_restore_multi_target_and_guest_tables_stay() {
    let input = program(
        r#"(func $single_loop (param $n i32)
            (loop $l
              (call $log (call $fork))
              (local.set $n (i32.sub (local.get $n) (i32.const 1)))
              (br_if $l (local.get $n))))
          (func $nested_two (param $n i32)
            (loop $l
              (call $log (call $fork))
              (call $log (call $fork))
              (local.set $n (i32.sub (local.get $n) (i32.const 1)))
              (br_if $l (local.get $n))))
          (func $guest_switch (param $k i32)
            (block $done
              (block $default
                (block $arm0
                  (br_table $arm0 $default (local.get $k)))
                (call $log (i32.const 10))
                (br $done))
              (call $log (i32.const 20)))
            (call $log (call $fork)))
          (func (export "_start")
            (call $single_loop (i32.const 2))
            (call $nested_two (i32.const 1))
            (call $guest_switch (i32.const 0))
            (call $guest_switch (i32.const 99)))"#,
    );
    let output = transform(&input, &TransformOptions::default()).expect("transform");
    let companion = synthesize_companion(
        &output.bytes,
        TargetOrdinals::All,
        &SynthesisOptions::default(),
    )
    .expect("companion");
    let comp_exports = export_indices(&companion.bytes);
    // Input functions: 4 imports (suspend, log, log64, logf64), then $fork (4), $fork_small (5),
    // $single_loop (6), $nested_two (7), $guest_switch (8), _start (9). All 6 defined functions
    // are in the closure (ordinals 0..6) and exported from the companion as `c<ordinal>`.
    let (single_trap, single_tables) = function_br_tables(&companion.bytes, comp_exports["c2"]);
    assert!(single_trap, "$single_loop copy has outer trap block");
    assert_eq!(
        single_tables.len(),
        1,
        "$single_loop keeps only entry_restore"
    );
    assert_eq!(
        single_tables[0].1, single_tables[0].2,
        "$single_loop restore defaults to trap"
    );

    let (nested_trap, nested_tables) = function_br_tables(&companion.bytes, comp_exports["c3"]);
    assert!(nested_trap, "$nested_two copy has outer trap block");
    assert_eq!(
        nested_tables.len(),
        2,
        "$nested_two keeps restore + inner route"
    );
    for (entries, default, trap_depth) in &nested_tables {
        assert_eq!(
            default, trap_depth,
            "$nested_two compiler table defaults to trap"
        );
        assert!(entries.iter().all(|target| target != trap_depth));
    }

    let (guest_trap, guest_tables) = function_br_tables(&companion.bytes, comp_exports["c4"]);
    assert!(guest_trap, "$guest_switch copy has outer trap block");
    assert_eq!(
        guest_tables.len(),
        2,
        "$guest_switch keeps restore + guest table"
    );
    // First table is compiler entry_restore (defaults to outer trap); second is guest br_table
    // (defaults to the guest's own $default block, never the outer trap).
    assert_eq!(
        guest_tables[0].1, guest_tables[0].2,
        "$guest_switch restore defaults to trap"
    );
    assert_ne!(
        guest_tables[1].1, guest_tables[1].2,
        "$guest_switch guest default stays guest"
    );

    let (expected, forks) = round_trip(&input);
    assert_eq!(forks, 6);
    assert!(expected.logs.contains(&"i32 10".to_string()));
    assert!(expected.logs.contains(&"i32 20".to_string()));
}

fn rewind_with_saved_site(
    wasm: &[u8],
    companion_wasm: &[u8],
    replacement_site: u32,
) -> Result<(), wasmtime::Trap> {
    use wafflify::abi::{self, Mode, header, record};
    let engines = oracle::engine();
    let module = wasmtime::Module::new(&engines.transformed, wasm).expect("compile");
    let comp_module =
        wasmtime::Module::new(&engines.transformed, companion_wasm).expect("compile companion");
    let mut store = wasmtime::Store::new(&engines.transformed, ());
    store.set_fuel(oracle::TRANSFORMED_FUEL).expect("fuel");
    let mut linker = wasmtime::Linker::new(&engines.transformed);
    linker.func_wrap("env", "log", |_: i32| {}).unwrap();
    linker.func_wrap("env", "log64", |_: i64| {}).unwrap();
    linker.func_wrap("env", "logf64", |_: f64| {}).unwrap();
    linker
        .func_wrap(
            abi::INTRINSIC_MODULE,
            abi::SUSPEND_IMPORT,
            |_: i32, _: i32| 0i32,
        )
        .unwrap();
    linker
        .func_wrap(abi::HOST_MODULE, abi::FORK_RESERVE_IMPORT, || 0i32)
        .unwrap();
    linker
        .func_wrap(abi::HOST_MODULE, abi::FORK_RESUME_IMPORT, || 0i32)
        .unwrap();
    let instance = linker
        .instantiate(&mut store, &module)
        .expect("instantiate");
    let memory = instance
        .get_memory(&mut store, oracle::MEMORY_EXPORT)
        .unwrap();
    let mut comp_linker = wasmtime::Linker::new(&engines.transformed);
    comp_linker.define(&store, "env", "memory", memory).unwrap();
    let main_exports: Vec<_> = module
        .exports()
        .filter(|e| e.name().starts_with(abi::RESERVED_EXPORT_PREFIX))
        .map(|e| e.name().to_string())
        .collect();
    for name in main_exports {
        if let Some(ext) = instance.get_export(&mut store, &name) {
            comp_linker
                .define(&store, abi::COMPANION_MAIN_MODULE, &name, ext)
                .unwrap();
        }
    }
    let comp_instance = comp_linker
        .instantiate(&mut store, &comp_module)
        .expect("instantiate companion");
    let copies_table = instance
        .get_table(&mut store, abi::COPIES_TABLE_EXPORT)
        .expect("copies table");
    let comp_export_names: Vec<_> = comp_module
        .exports()
        .filter_map(|e| {
            e.name()
                .strip_prefix(abi::COMPANION_COPY_EXPORT_PREFIX)
                .and_then(|s| s.parse::<u64>().ok())
                .map(|ord| (ord, e.name().to_string()))
        })
        .collect();
    for (ord, name) in comp_export_names {
        let func = comp_instance.get_func(&mut store, &name).unwrap();
        copies_table
            .set(&mut store, ord, wasmtime::Ref::Func(Some(func)))
            .unwrap();
    }
    instance
        .get_typed_func::<(), ()>(&mut store, abi::ROOT_EXPORT)
        .unwrap()
        .call(&mut store, ())
        .expect("capture run");
    let state = instance
        .get_typed_func::<(), i32>(&mut store, abi::STATE_EXPORT)
        .unwrap()
        .call(&mut store, ())
        .unwrap();
    assert_eq!(state as u32, Mode::Captured.value());
    let arena = instance
        .get_typed_func::<(), i32>(&mut store, abi::ARENA_EXPORT)
        .unwrap()
        .call(&mut store, ())
        .unwrap() as usize;
    let data = memory.data_mut(&mut store);
    let read_u32 =
        |buf: &[u8], offset: usize| u32::from_le_bytes(buf[offset..offset + 4].try_into().unwrap());
    let mut top = read_u32(data, arena + header::TOP as usize) as usize;
    let mut trailer = top - record::TRAILER_BYTES as usize;
    if read_u32(data, trailer + record::FUNCTION_ID as usize) == record::GLOBALS_IMAGE_MARKER {
        let globals_bytes = read_u32(data, trailer + record::SITE_ID as usize) as usize;
        top = trailer - globals_bytes;
        trailer = top - record::TRAILER_BYTES as usize;
    }
    let site_offset = trailer + record::SITE_ID as usize;
    data[site_offset..site_offset + 4].copy_from_slice(&replacement_site.to_le_bytes());
    instance
        .get_typed_func::<i32, ()>(&mut store, abi::REWIND_EXPORT)
        .unwrap()
        .call(&mut store, arena as i32)
        .expect("rewind setup");
    instance
        .get_typed_func::<(), ()>(&mut store, abi::ROOT_EXPORT)
        .unwrap()
        .call(&mut store, ())
        .map_err(|error| {
            error
                .downcast_ref::<wasmtime::Trap>()
                .copied()
                .expect("wasm trap")
        })
}

fn function_operators(wasm: &[u8], index: u32) -> Vec<wasmparser::Operator<'_>> {
    use wasmparser::{Payload, TypeRef};
    let mut imported = 0u32;
    let mut defined = 0u32;
    for payload in wasmparser::Parser::new(0).parse_all(wasm) {
        let payload = payload.expect("parse");
        if let Payload::ImportSection(reader) = payload {
            imported += reader
                .into_imports()
                .filter(|i| matches!(i.as_ref().expect("import").ty, TypeRef::Func(_)))
                .count() as u32;
            continue;
        }
        let Payload::CodeSectionEntry(body) = payload else {
            continue;
        };
        if imported + defined == index {
            return body
                .get_operators_reader()
                .expect("operators")
                .into_iter()
                .map(|op| op.expect("operator"))
                .collect();
        }
        defined += 1;
    }
    panic!("no function {index}");
}

/// Maps each site in a chunked restore prologue to the owning outlined restore function it calls,
/// and returns `(chunk_restore_functions, site_owner_functions)`.
fn prologue_restore_owners(wasm: &[u8], prologue: u32) -> (Vec<u32>, Vec<u32>) {
    use wasmparser::Operator;
    let ops = function_operators(wasm, prologue);
    let table_pos = ops
        .iter()
        .position(|op| matches!(op, Operator::BrTable { .. }))
        .expect("prologue restore br_table");
    let Operator::BrTable { targets } = &ops[table_pos] else {
        unreachable!();
    };
    let depths: Vec<u32> = targets.targets().map(|t| t.expect("target")).collect();
    let chunk_funcs: Vec<u32> = ops[table_pos + 1..]
        .iter()
        .filter_map(|op| match *op {
            Operator::Call { function_index } => Some(function_index),
            _ => None,
        })
        .collect();
    // Each chunk arm closes after the br_table in order `0..chunk_count`, matching depth 0..k;
    // the trailing call after `done` is the resume body itself.
    let chunk_count = depths.iter().copied().max().expect("nonempty depths") as usize + 1;
    let restore_funcs = chunk_funcs[..chunk_count].to_vec();
    let site_owners = depths
        .into_iter()
        .map(|depth| restore_funcs[depth as usize])
        .collect();
    (restore_funcs, site_owners)
}

fn assert_chunk_restore_holes(wasm: &[u8], restore_funcs: &[u32], site_owners: &[u32]) {
    for &func in restore_funcs {
        let (has_trap, tables) = function_br_tables(wasm, func);
        assert!(
            has_trap,
            "restore function {func} must have outer trap block"
        );
        assert_eq!(tables.len(), 1, "restore function {func} has one br_table");
        let (entries, default, trap_depth) = &tables[0];
        assert_eq!(
            default, trap_depth,
            "restore function {func} default must trap"
        );
        assert_eq!(entries.len(), site_owners.len());
        for (site, (&target, &owner)) in entries.iter().zip(site_owners).enumerate() {
            let is_live = target != *trap_depth;
            assert_eq!(
                is_live,
                owner == func,
                "restore {func} site {site} live={is_live} owner={owner}"
            );
        }
    }
}

/// Chunked restore tables in `wide_restore(330)` keep trap defaults and exact per-site sparse
/// trap holes for every out-of-chunk slot, and corrupting a saved site to an out-of-range index
/// traps in both whole and split copies.
#[test]
fn restore_tables_keep_trap_defaults_sparse_holes_and_trap_on_invalid_saved_sites() {
    let wide = transform(&wide_restore(330), &TransformOptions::default()).expect("transform");
    // Input functions: 4 imports, $fork (4), $fork_small (5), $maybe_fork (6), _start (7).
    // `_start` (ordinal 3) outlines its normal body, so its split prologue stays eager in `main`.
    let wide_map = wafflify::rewind_map::RewindMap::extract(&wide.bytes).expect("rewind map");
    let start_prologue = match wide_map.closures[3].kind {
        wafflify::rewind_map::ClosureKind::Eager { copy_fidx } => copy_fidx,
        _ => panic!("expected outlined _start to remain eager in main"),
    };
    let (prologue_trap, prologue_tables) = function_br_tables(&wide.bytes, start_prologue);
    assert!(prologue_trap, "split prologue must have outer trap block");
    assert_eq!(
        prologue_tables.len(),
        1,
        "split prologue has one chunk dispatch table"
    );
    assert_eq!(
        prologue_tables[0].1, prologue_tables[0].2,
        "split prologue br_table default must trap"
    );
    let (restore_funcs, site_owners) = prologue_restore_owners(&wide.bytes, start_prologue);
    assert!(
        restore_funcs.len() >= 2,
        "expected multiple chunked restore functions, got {}",
        restore_funcs.len()
    );
    assert_eq!(site_owners.len(), 330);
    assert_chunk_restore_holes(&wide.bytes, &restore_funcs, &site_owners);

    let one_site = program(
        r#"(func (export "_start")
            (call $log (call $fork)))"#,
    );
    let main = transform(&one_site, &TransformOptions::default()).expect("transform");
    let whole_comp = synthesize_companion(
        &main.bytes,
        TargetOrdinals::All,
        &SynthesisOptions {
            split_copies_above: u32::MAX,
            ..SynthesisOptions::default()
        },
    )
    .expect("whole companion");
    let split_comp = synthesize_companion(
        &main.bytes,
        TargetOrdinals::All,
        &SynthesisOptions {
            split_copies_above: 0,
            ..SynthesisOptions::default()
        },
    )
    .expect("split companion");

    for (label, comp_wasm) in [("whole", &whole_comp.bytes), ("split", &split_comp.bytes)] {
        assert_eq!(
            rewind_with_saved_site(&main.bytes, comp_wasm, 0),
            Ok(()),
            "{label}: valid site 0 should resume"
        );
        for invalid in [1u32, u32::MAX] {
            assert_eq!(
                rewind_with_saved_site(&main.bytes, comp_wasm, invalid),
                Err(wasmtime::Trap::UnreachableCodeReached),
                "{label}: invalid site {invalid} must trap"
            );
        }
    }
}

/// A function whose copy is over the optimizing tier's cutoff because of its entry restore: each
/// of `sites` sites saves a different set of `sites` locals (the local read right after a site is
/// never read again), so every site has its own layout and restore.
fn wide_restore(sites: u32) -> Vec<u8> {
    let locals = " (local i32)".repeat(sites as usize);
    let mut body = String::new();
    for local in 0..sites {
        body.push_str(&format!(
            "(local.set {local} (i32.const {}))\n",
            local * 7 + 1
        ));
    }
    for site in 0..sites {
        body.push_str(&format!(
            "(call $maybe_fork (i32.const {site})) (call $log (local.get {site}))\n"
        ));
    }
    program(&format!(
        r#"(func $maybe_fork (param i32)
            (if (i32.eq (i32.rem_u (local.get 0) (i32.const 97)) (i32.const 5))
              (then (drop (call $fork)))))
          (func (export "_start"){locals}
            {body})"#
    ))
}

/// A copy over the split threshold becomes a restore prologue and a resume body, and no body on
/// the rewind path is then over the cutoff. Whole, the same copy is over it.
#[test]
fn copies_over_the_threshold_are_split_under_the_cutoff() {
    let input = wide_restore(230);
    let output = transform(&input, &TransformOptions::default()).expect("transform");
    let whole = synthesize_companion(
        &output.bytes,
        TargetOrdinals::All,
        &SynthesisOptions {
            split_copies_above: u32::MAX,
            outline_above: OUTLINE_ABOVE,
        },
    )
    .expect("whole companion");
    assert_eq!(whole.split_copies, 0);
    assert!(
        whole.largest_body_bytes > OPTIMIZING_TIER_MAX_BODY_BYTES as usize,
        "the fixture's whole copy is {} bytes",
        whole.largest_body_bytes
    );
    let split = synthesize_companion(
        &output.bytes,
        TargetOrdinals::All,
        &SynthesisOptions::default(),
    )
    .expect("split companion");
    assert_eq!(split.split_copies, 1);
    assert_eq!(split.cutoff_breaches, 0);
    assert_bodies_fit(&input, &output);
    let engines = oracle::engine();
    let expected = oracle::reference(&engines, &input);
    assert!(
        matches!(expected.end, End::Returned(_)),
        "{:?}",
        expected.end
    );
    let comparison = oracle::compare(&engines, &input, &output.bytes, &expected)
        .unwrap_or_else(|mismatch| panic!("{mismatch:?}"));
    assert_eq!(comparison, oracle::Comparison::Matched { forks: 3 });
}

/// The threshold compares the copy's emitted body, so a small copy stays whole by default and is
/// split when the threshold is lower than it.
#[test]
fn the_threshold_compares_the_emitted_copy() {
    let input = program(
        r#"(func (export "_start") (local $x i32)
            (local.set $x (call $fork))
            (call $log (local.get $x)))"#,
    );
    let output = transform(&input, &TransformOptions::default()).expect("transform");
    let whole = synthesize_companion(
        &output.bytes,
        TargetOrdinals::All,
        &SynthesisOptions::default(),
    )
    .expect("companion");
    assert_eq!(whole.split_copies, 0);
    let largest = whole.largest_body_bytes;
    assert!(largest < SPLIT_COPIES_ABOVE as usize);
    let at = SynthesisOptions {
        split_copies_above: largest as u32,
        outline_above: OUTLINE_ABOVE,
    };
    assert_eq!(
        synthesize_companion(&output.bytes, TargetOrdinals::All, &at)
            .expect("at")
            .split_copies,
        0
    );
    let below = SynthesisOptions {
        split_copies_above: largest as u32 - 1,
        outline_above: OUTLINE_ABOVE,
    };
    assert_eq!(
        synthesize_companion(&output.bytes, TargetOrdinals::All, &below)
            .expect("below")
            .split_copies,
        1
    );
}

/// A resume body takes every local as a parameter, so a copy whose function has more locals than
/// a function type may have parameters stays whole.
#[test]
fn a_copy_with_too_many_locals_for_parameters_stays_whole() {
    let input = program(
        r#"(func (export "_start") (local i32) (local i64)
            (local.set 0 (call $fork))
            (call $log (local.get 0)))"#,
    );
    let locals = " (local i32)".repeat(1000);
    let wide = program(&format!(
        r#"(func (export "_start"){locals}
            (local.set 0 (call $fork))
            (local.set 999 (local.get 0))
            (call $log (local.get 999)))"#
    ));
    let every = SynthesisOptions {
        split_copies_above: 0,
        outline_above: OUTLINE_ABOVE,
    };
    let narrow_out = transform(&input, &TransformOptions::default()).expect("transform");
    let narrow =
        synthesize_companion(&narrow_out.bytes, TargetOrdinals::All, &every).expect("narrow");
    assert_eq!(narrow.split_copies, 3, "every copy is split");
    let wide_out = transform(&wide, &TransformOptions::default()).expect("transform");
    let wide = synthesize_companion(&wide_out.bytes, TargetOrdinals::All, &every).expect("wide");
    assert_eq!(wide.split_copies, 2, "only $fork and $fork_small are split");
}

/// A function with results whose sites sit seven constructs deep, in groups of blocks, with a
/// branch out of the groups on the second pass and a return from among them on the third. Its
/// resume body is over the cutoff, and the only places to cut it are deep inside.
fn deep_sites(sites: u32) -> Vec<u8> {
    let mut groups = String::new();
    for site in 0..sites {
        if site % 400 == 0 {
            groups.push_str("(block\n");
        }
        groups.push_str(&format!(
            "(call $maybe_fork (i32.add (i32.const {site}) (i32.mul (local.get $i) (i32.const 7))))
             (local.set $acc (i32.add (local.get $acc) (i32.const {site})))\n"
        ));
        if site == sites / 2 {
            groups.push_str("(br_if $next (i32.eq (local.get $i) (i32.const 1)))\n");
        }
        if site == sites * 3 / 4 {
            groups.push_str(
                "(if (i32.eq (local.get $i) (i32.const 2)) (then (return (local.get $acc))))\n",
            );
        }
        if site % 400 == 399 || site + 1 == sites {
            groups.push_str(")\n");
        }
    }
    program(&format!(
        r#"(func $maybe_fork (param i32)
            (if (i32.eq (i32.rem_u (local.get 0) (i32.const 997)) (i32.const 5))
              (then (drop (call $fork)))))
          (func $work (param $n i32) (result i32) (local $acc i32) (local $i i32)
            (loop $again
              (block $next
                (block (block (block (block
                  (if (i32.ge_s (local.get $n) (i32.const 0))
                    (then (block {groups}))))))))
              (local.set $i (i32.add (local.get $i) (i32.const 1)))
              (br_if $again (i32.lt_u (local.get $i) (i32.const 3))))
            (local.get $acc))
          (func (export "_start") (call $log (call $work (i32.const 1))))"#
    ))
}

/// A resume body over the outline threshold is cut into functions deep inside its constructs
/// until every body on the rewind path is under the cutoff, and the program still forks and
/// resumes the same way, through the branch and the return that leave the outlined runs.
#[test]
fn resume_bodies_over_the_threshold_are_outlined_under_the_cutoff() {
    let input = deep_sites(2600);
    // Keep normal bodies unoutlined so `$work` stays lazy and exercises companion outlining.
    let unoutlined_main = transform(
        &input,
        &TransformOptions {
            outline_above: u32::MAX,
            ..TransformOptions::default()
        },
    )
    .expect("transform");
    let unoutlined = synthesize_companion(
        &unoutlined_main.bytes,
        TargetOrdinals::All,
        &SynthesisOptions {
            split_copies_above: SPLIT_COPIES_ABOVE,
            outline_above: u32::MAX,
        },
    )
    .expect("companion");
    assert_eq!(unoutlined.outlined_functions, 0);
    assert!(
        unoutlined.largest_body_bytes > OPTIMIZING_TIER_MAX_BODY_BYTES as usize,
        "the fixture's resume body is {} bytes",
        unoutlined.largest_body_bytes
    );
    let engines = oracle::engine();
    let expected = oracle::reference(&engines, &input);
    assert!(
        matches!(expected.end, End::Returned(_)),
        "{:?}",
        expected.end
    );
    // First prove lazy companion outlining directly: `$work` stays lazy in `unoutlined_main`,
    // and companion synthesis outlines its >128 KB resume body under `OUTLINE_ABOVE`.
    let lazy_outlined = synthesize_companion(
        &unoutlined_main.bytes,
        TargetOrdinals::All,
        &SynthesisOptions {
            split_copies_above: SPLIT_COPIES_ABOVE,
            outline_above: OUTLINE_ABOVE,
        },
    )
    .expect("lazy outlined companion");
    assert!(lazy_outlined.outlined_functions > 0);
    assert!(lazy_outlined.largest_body_bytes <= OUTLINE_ABOVE as usize);
    let lazy_cmp = oracle::compare_with_synthesis(
        &engines,
        &input,
        &unoutlined_main.bytes,
        &expected,
        oracle::Suspends::Captured,
        SynthesisOptions {
            split_copies_above: SPLIT_COPIES_ABOVE,
            outline_above: OUTLINE_ABOVE,
        },
    )
    .unwrap_or_else(|mismatch| panic!("lazy companion outlining: {mismatch:?}"));
    assert_eq!(
        lazy_cmp.comparison,
        oracle::Comparison::Matched { forks: 5 }
    );
    // The default threshold, and a lower one that cuts the groups apart too.
    for outline_above in [OUTLINE_ABOVE, 20_000] {
        let options = TransformOptions {
            outline_above,
            ..TransformOptions::default()
        };
        let outlined = transform(&input, &options).expect("transform");
        let synthesis = SynthesisOptions {
            split_copies_above: SPLIT_COPIES_ABOVE,
            outline_above,
        };
        let companion =
            synthesize_companion(&outlined.bytes, TargetOrdinals::All, &synthesis).expect("comp");
        assert!(outlined.stats.outlined_functions > 0 || companion.outlined_functions > 0);
        assert!(outlined.stats.largest_rewind_body_bytes <= outline_above as usize);
        assert!(companion.largest_body_bytes <= outline_above as usize);
        assert_bodies_fit(&input, &outlined);
        let comparison = oracle::compare_with_synthesis(
            &engines,
            &input,
            &outlined.bytes,
            &expected,
            oracle::Suspends::Captured,
            synthesis,
        )
        .unwrap_or_else(|mismatch| panic!("{outline_above}: {mismatch:?}"));
        assert_eq!(
            comparison.comparison,
            oracle::Comparison::Matched { forks: 5 }
        );
    }
}

/// A normal body whose runs sit seven constructs deep is outlined on its own, with whole rewind
/// copies. Selection reads each construct's arms by their offsets in the measured body, which
/// debug builds check nest inside the construct; the program still forks and resumes the same
/// way.
#[test]
fn normal_bodies_are_outlined_deep_inside_their_constructs() {
    let input = deep_sites(2600);
    let options = TransformOptions {
        split_copies_above: u32::MAX,
        outline_above: 20_000,
        ..TransformOptions::default()
    };
    let outlined = transform(&input, &options).expect("transform");
    assert_eq!(outlined.stats.split_copies, 0);
    assert!(outlined.stats.normal_outlined_functions > 1);
    assert!(outlined.stats.largest_normal_body_bytes <= 20_000);
    let engines = oracle::engine();
    let expected = oracle::reference(&engines, &input);
    let comparison = oracle::compare(&engines, &input, &outlined.bytes, &expected)
        .unwrap_or_else(|mismatch| panic!("{mismatch:?}"));
    assert_eq!(comparison, oracle::Comparison::Matched { forks: 5 });
}

/// A small input whose normal body and restore prologue both grow over the cutoff: each site's
/// capture saves, and each restore pops, a different set of locals. The normal body is outlined
/// and the prologue's restores move into restore functions, so no body crosses the cutoff, and
/// the program still forks and resumes the same way.
#[test]
fn normal_bodies_and_prologues_over_the_threshold_are_outlined() {
    let input = wide_restore(330);
    let whole = TransformOptions {
        outline_above: u32::MAX,
        ..TransformOptions::default()
    };
    let whole = transform(&input, &whole).expect("transform");
    assert!(
        whole.stats.largest_normal_body_bytes > OPTIMIZING_TIER_MAX_BODY_BYTES as usize,
        "the fixture's normal body is {} bytes",
        whole.stats.largest_normal_body_bytes
    );
    let whole_companion = synthesize_companion(
        &whole.bytes,
        TargetOrdinals::All,
        &SynthesisOptions {
            split_copies_above: SPLIT_COPIES_ABOVE,
            outline_above: u32::MAX,
        },
    )
    .expect("companion");
    assert!(
        whole_companion.largest_body_bytes > OPTIMIZING_TIER_MAX_BODY_BYTES as usize,
        "the fixture's prologue is {} bytes",
        whole_companion.largest_body_bytes
    );
    let outlined = transform(&input, &TransformOptions::default()).expect("transform");
    assert!(outlined.stats.normal_outlined_functions > 0);
    assert!(outlined.stats.outlined_functions > 0, "restore functions");
    assert_eq!(outlined.stats.normal_bodies_over_cutoff, 0);
    assert_bodies_fit(&input, &outlined);
    let engines = oracle::engine();
    let expected = oracle::reference(&engines, &input);
    let comparison = oracle::compare(&engines, &input, &outlined.bytes, &expected)
        .unwrap_or_else(|mismatch| panic!("{mismatch:?}"));
    assert_eq!(comparison, oracle::Comparison::Matched { forks: 4 });
}

/// `count` statements from `first` on that add to `$acc` and, every third one, to parameter 0,
/// with a fork every 1,500.
fn filler(first: u32, count: u32) -> String {
    let mut body = String::new();
    for statement in first..first + count {
        if statement % 1500 == 700 {
            body.push_str("(drop (call $fork))\n");
        } else if statement % 3 == 0 {
            body.push_str("(local.set 0 (i32.add (local.get 0) (i32.const 1)))\n");
        } else {
            body.push_str(&format!(
                "(local.set $acc (i32.add (local.get $acc) (i32.const {statement})))\n"
            ));
        }
    }
    body
}

/// A function over the thresholds below whose `try_table` writes `$x` and then calls a function
/// that throws to the handler, which reads `$x` after the throw. Every run around the
/// `try_table` writes parameter 0, which is read at the end.
fn throw_after_a_write() -> Vec<u8> {
    let before = filler(0, 2000);
    let try_head = filler(2000, 3000);
    let try_tail = filler(5000, 3000);
    let after = filler(8000, 2000);
    program(&format!(
        r#"(tag $boom)
          (func $thrower (param i32) (if (local.get 0) (then (throw $boom))))
          (func $work (param $p i32) (param $n i32) (result i32) (local $x i32) (local $acc i32)
            {before}
            (block $caught
              (try_table (catch_all $caught)
                {try_head}
                (local.set $x (i32.add (local.get $n) (i32.const 40)))
                (call $thrower (local.get $n))
                (local.set $x (i32.const 0))
                {try_tail}))
            (call $log (local.get $x))
            {after}
            (call $log (local.get $p))
            (local.get $acc))
          (func (export "_start") (call $log (call $work (i32.const 3) (i32.const 1))))"#
    ))
}

/// A throw out of an outlined run would leave its writes in the outlined function's frame, so no
/// run inside a `try_table` body is outlined: the handler still reads what the body wrote before
/// the throw, on the normal path and on the resume path.
#[test]
fn a_throw_to_a_handler_keeps_the_writes_before_it() {
    let input = throw_after_a_write();
    let engines = oracle::engine();
    let expected = oracle::reference(&engines, &input);
    let End::Returned(_) = &expected.end else {
        panic!("{:?}", expected.end);
    };
    assert!(
        expected.logs.contains(&"i32 41".to_string()),
        "{:?}",
        expected.logs
    );
    let normal = TransformOptions {
        outline_above: 50_000,
        ..TransformOptions::default()
    };
    let resume = TransformOptions {
        split_copies_above: 0,
        ..normal
    };
    // The protected body alone exceeds this limit. Cutting around it would add
    // bytes without bringing another body under the optimizing cutoff.
    let fallback = TransformOptions {
        outline_above: 20_000,
        ..resume
    };
    for options in [normal, resume, fallback] {
        let output = transform(&input, &options).expect("transform");
        assert_eq!(
            output.stats.normal_outlined_functions > 0,
            options != fallback
        );
        assert_eq!(output.stats.outlined_functions > 0, options == resume);
        assert_bodies_fit(&input, &output);
        let comparison = oracle::compare(&engines, &input, &output.bytes, &expected)
            .unwrap_or_else(|mismatch| panic!("{options:?}: {mismatch:?}"));
        assert_eq!(comparison, oracle::Comparison::Matched { forks: 5 });
    }
}

/// Outlined runs that write a parameter return it to the caller, which reads it between them
/// and after them, on the normal path and on the resume path.
#[test]
fn an_outlined_run_writes_a_parameter() {
    let first = filler(0, 6000);
    let second = filler(6000, 6000);
    let input = program(&format!(
        r#"(func $work (param $p i32) (result i32) (local $acc i32)
            {first}
            (call $log (local.get $p))
            {second}
            (call $log (local.get $p))
            (local.get $acc))
          (func (export "_start") (call $log (call $work (i32.const 3))))"#
    ));
    let engines = oracle::engine();
    let expected = oracle::reference(&engines, &input);
    let normal = TransformOptions {
        outline_above: 20_000,
        ..TransformOptions::default()
    };
    let resume = TransformOptions {
        split_copies_above: 0,
        ..normal
    };
    for options in [normal, resume] {
        let output = transform(&input, &options).expect("transform");
        assert!(output.stats.normal_outlined_functions > 0);
        assert_bodies_fit(&input, &output);
        let comparison = oracle::compare(&engines, &input, &output.bytes, &expected)
            .unwrap_or_else(|mismatch| panic!("{options:?}: {mismatch:?}"));
        assert_eq!(comparison, oracle::Comparison::Matched { forks: 8 });
    }
}

/// A body the pass can't bring under the cutoff breaks its rules, and the stats count it: here
/// the resume body of a function whose sites all sit in one `try_table` over the cutoff. A
/// function with more than 1,000 values is neither split nor outlined, so its bodies over the
/// cutoff are counted apart, as exempt.
#[test]
fn bodies_left_over_the_cutoff_are_counted() {
    let shielded = filler(0, 15_000);
    let input = program(&format!(
        r#"(func $work (param $p i32) (result i32) (local $acc i32)
            (block $caught (try_table (catch_all $caught) {shielded}))
            (local.get $acc))
          (func (export "_start") (call $log (call $work (i32.const 3))))"#
    ));
    let output = transform(&input, &TransformOptions::default()).expect("transform");
    assert_eq!(output.stats.split_copies, 1);
    assert!(output.stats.rewind_bodies_over_cutoff > 0);
    assert_eq!(
        output.stats.cutoff_breaches,
        output.stats.rewind_bodies_over_cutoff
    );
    assert_eq!(output.stats.wide_bodies_over_cutoff, 0);
    let locals = " (local i32)".repeat(1000);
    let body = filler(0, 15_000);
    let wide = program(&format!(
        r#"(func $work (param $p i32) (result i32) (local $acc i32){locals}
            {body}
            (local.get $acc))
          (func (export "_start") (call $log (call $work (i32.const 3))))"#
    ));
    let output = transform(&wide, &TransformOptions::default()).expect("transform");
    assert_eq!(output.stats.split_copies, 0);
    assert_eq!(output.stats.normal_outlined_functions, 0);
    assert_eq!(
        output.stats.wide_bodies_over_cutoff, 1,
        "the normal body in main (its lazy copy lives in the companion)"
    );
    assert_eq!(output.stats.cutoff_breaches, 0);
    let wide_companion = synthesize_companion(
        &output.bytes,
        TargetOrdinals::All,
        &SynthesisOptions::default(),
    )
    .expect("wide companion");
    assert!(
        wide_companion.largest_body_bytes > OPTIMIZING_TIER_MAX_BODY_BYTES as usize,
        "wide companion copy stays whole"
    );
}
