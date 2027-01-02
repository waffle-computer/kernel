//! Execute the same guest before and after preparation in an engine with shared memories.
//! The high addresses reserve virtual space. Only a few pieces are resident.
mod common;
use std::fmt::Write as _;
use std::io::Write;
use std::process::{Command, Stdio};
use wafflify::interrupt::Profile;
use wafflify::lazy::{SynthesisOptions, TargetOrdinals, synthesize_companion};
use wafflify::{ProcessOptions, process};

const AREA: u32 = 65536;
fn options() -> ProcessOptions {
    let mut options = ProcessOptions::default();
    options.interrupt.profile = Profile::Supervised;
    options.interrupt.store_notes = Some(AREA);
    options
}

#[test]
fn rejects_missing_or_misaligned_room_and_private_memory() {
    let guest = common::module(r#"(module (import "env" "memory" (memory 34 64 shared)))"#);
    for address in [0, 1, AREA + 4, 2 * AREA, u32::MAX - 15] {
        let mut opts = options();
        opts.interrupt.store_notes = Some(address);
        assert!(process(&guest, &opts).is_err(), "address {address}");
    }
    let mut private = options();
    private.interrupt.profile = Profile::Ordinary;
    assert!(process(&common::module("(module (memory 64))"), &private).is_err());
}

/// A number of the kernel's `StoreNotes`, such as `room: 32 << 10,`.
fn of_the_kernel(name: &str) -> u32 {
    let contract =
        include_str!("../../../packages/waffle/kernel/shared-memory/exchange/contract.ts");
    let value = contract
        .lines()
        .find_map(|line| {
            line.trim()
                .strip_prefix(name)?
                .strip_prefix(": ")?
                .strip_suffix(',')
        })
        .unwrap();
    let (number, shift) = value.split_once(" << ").unwrap_or((value, "0"));
    number.parse::<u32>().unwrap() << shift.parse::<u32>().unwrap()
}

#[test]
fn reservation_is_exactly_what_the_kernel_uses_for_any_number_of_threads() {
    // This workspace is also distributed without kernel sources. Compare the two
    // sides here, without adding a production dependency on the kernel. Threads that
    // find all rooms taken have theirs elsewhere, so MAX_THREADS has no part in this.
    let rooms = of_the_kernel("rooms") * of_the_kernel("room");
    let required = of_the_kernel("header") + of_the_kernel("bytes") + rooms;
    // Every program that is linked for it has reserved this much.
    assert_eq!(required, 2_129_936);
    let guest = common::module(r#"(module (import "env" "memory" (memory 64 64 shared)))"#);
    let mut opts = options();
    let exact = 64 * AREA - required;
    opts.interrupt.store_notes = Some(exact);
    process(&guest, &opts).unwrap();
    opts.interrupt.store_notes = Some(exact + 16);
    assert!(process(&guest, &opts).is_err());
}

#[test]
fn rewind_copies_reuse_the_programs_store_and_atomic_helpers() {
    let source = include_str!("fixtures/threaded.wat")
        .replace("memory 2 16", "memory 64 128")
        .replace(
            "(func $main (result i32)\n    call $fork)",
            // The offset puts the destination in the next piece. The address is on
            // the suspended stack while the fork computes the value to store.
            "(func $main (result i32) (i32.store offset=4 (i32.const 3145724) (call $fork)) (i32.const 0))",
        );
    let mut opts = options();
    opts.interrupt.store_notes = Some(2 * AREA);
    let program = process(&common::module(&source), &opts).unwrap();
    let copy = synthesize_companion(
        &program.bytes,
        TargetOrdinals::All,
        &SynthesisOptions::default(),
    )
    .unwrap();
    assert!(!copy.ordinals.is_empty());
    wasmparser::Validator::new()
        .validate_all(&copy.bytes)
        .unwrap();
    run_bun("tests/rewind-store.ts", &program.bytes, &copy.bytes);
}

fn stores(wat: &mut String) {
    for op in [
        "i32.store",
        "i32.store8",
        "i32.store16",
        "i64.store",
        "i64.store8",
        "i64.store16",
        "i64.store32",
        "f32.store",
        "f64.store",
        "v128.store",
        "v128.store8_lane",
        "v128.store16_lane",
        "v128.store32_lane",
        "v128.store64_lane",
    ] {
        let value = match &op[..3] {
            "i32" => "i32.const 0x12345678",
            "i64" => "i64.const 0x1122334455667788",
            "f32" => "f32.const -123.5",
            "f64" => "f64.const -123.5",
            _ => "v128.const i32x4 0x11223344 0x55667788 0x99aabbcc 0xddeeff01",
        };
        let lane = if op.ends_with("lane") { " 1" } else { "" };
        writeln!(
            wat,
            r#"(func (export "{op}") (param i32) local.get 0 {value} {op} offset=19{lane})"#
        )
        .unwrap();
    }
}

// The seven widths in each atomic family are in opcode order.
fn atomics(wat: &mut String) {
    let mut code = 0x10;
    for family in [
        "load", "store", "add", "sub", "and", "or", "xor", "xchg", "cmpxchg",
    ] {
        for (ty, width) in [
            ("i32", ""),
            ("i64", ""),
            ("i32", "8"),
            ("i32", "16"),
            ("i64", "8"),
            ("i64", "16"),
            ("i64", "32"),
        ] {
            atomic_case(wat, code, family, ty, width);
            code += 1;
        }
    }
}

fn atomic_case(wat: &mut String, code: u32, family: &str, ty: &str, width: &str) {
    let suffix = if width.is_empty() { "" } else { "_u" };
    let (op, args, result) = match family {
        "load" => (format!("load{width}{suffix}"), 0, format!("(result {ty})")),
        "store" => (format!("store{width}"), 1, String::new()),
        _ => (
            format!("rmw{width}.{family}{suffix}"),
            if family == "cmpxchg" { 2 } else { 1 },
            format!("(result {ty})"),
        ),
    };
    let params = format!(" {ty}").repeat(args);
    let operands = ["", "local.get 1", "local.get 1 local.get 2"][args];
    writeln!(wat, r#"(func (export "op{code}") (param i32{params}) {result} local.get 0 {operands} {ty}.atomic.{op} offset=19)"#).unwrap();
}

fn guest() -> Vec<u8> {
    let mut wat = String::from(
        r#"(module (import "env" "memory" (memory 64 65536 shared))
        (data $d "abcdefgh")
        (data $large "LARGE_SEGMENT")
        (func (export "largeInit") (param i32 i32) local.get 0 i32.const 0 local.get 1 memory.init $large)
        (func (export "computedFill") (param i32 i32)
          local.get 0 i32.const 123 local.get 1 i32.const 1 i32.add memory.fill)
        (func (export "computedCopy") (param i32 i32)
          local.get 0 i32.const 0 local.get 1 i32.const 1 i32.add memory.copy)
        (func (export "init") (param i32 i32) local.get 0 i32.const 0 local.get 1 memory.init $d)
        (func (export "copy") (param i32 i32 i32) local.get 0 local.get 1 local.get 2 memory.copy)
        (func (export "fill") (param i32 i32 i32) local.get 0 local.get 1 local.get 2 memory.fill)
        (func (export "short") (param i32) local.get 0 i32.const 123 i32.const 4 memory.fill)
        (func (export "op0") (param i32 i32) (result i32) local.get 0 local.get 1 memory.atomic.notify offset=19)
        (func (export "op1") (param i32 i32 i64) (result i32) local.get 0 local.get 1 local.get 2 memory.atomic.wait32 offset=19)
        (func (export "op2") (param i32 i64 i64) (result i32) local.get 0 local.get 1 local.get 2 memory.atomic.wait64 offset=19)
        (func (export "fence") atomic.fence)
    "#,
    );
    stores(&mut wat);
    atomics(&mut wat);
    wat.push(')');
    common::module(&wat.replace("LARGE_SEGMENT", &"x".repeat(2048)))
}

#[test]
fn store_and_atomic_results_match_the_original_above_two_gib() {
    let original = guest();
    let mut opts = options();
    opts.interrupt.interval = 1;
    let noted = process(&original, &opts).unwrap();
    assert_eq!(noted.interrupt.waits, 2);
    let fences = wasmparser::Parser::new(0)
        .parse_all(&noted.bytes)
        .filter_map(|part| {
            let wasmparser::Payload::CodeSectionEntry(body) = part.unwrap() else {
                return None;
            };
            Some(
                body.get_operators_reader()
                    .unwrap()
                    .into_iter()
                    .filter(|op| matches!(op, Ok(wasmparser::Operator::AtomicFence { .. })))
                    .count(),
            )
        })
        .sum::<usize>();
    assert_eq!(
        fences, 1,
        "the mapped callback cannot replace a thread fence"
    );
    run_bun("tests/store-notes.ts", &original, &noted.bytes);
}

fn run_bun(script: &str, first: &[u8], second: &[u8]) {
    let mut child = Command::new(std::env::var_os("WAFFLIFY_BUN").unwrap_or_else(|| "bun".into()))
        .arg(script)
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    input
        .write_all(&(first.len() as u32).to_le_bytes())
        .unwrap();
    input.write_all(first).unwrap();
    input.write_all(second).unwrap();
    drop(input);
    assert!(child.wait().unwrap().success());
}
