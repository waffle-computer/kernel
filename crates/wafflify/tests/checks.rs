//! Where a program checks in, and what an instruction that moves many bytes takes off the
//! countdown. Each program runs, so that these tests see checks as a host does.

mod common;

use wafflify::interrupt::{self, InterruptOptions, Place};
use wasmtime::{Caller, Engine, Instance, Linker, Module, Store, Val};

/// Functions that call each other without a loop.
const ROWS: u32 = 40;

fn instrumented(wat: &str, options: &InterruptOptions) -> interrupt::Instrumented {
    interrupt::instrument(&common::module(wat), options, &[]).expect("instrument")
}

fn entries(wat: &str) -> u32 {
    instrumented(wat, &InterruptOptions::default())
        .stats
        .entries
}

/// A host that says no after `checks` checks, and counts them.
struct Host {
    seen: u64,
    most: u64,
}

fn start(bytes: &[u8], most: u64) -> (Store<Host>, Instance) {
    let engine = Engine::default();
    let module = Module::new(&engine, bytes).expect("compile");
    let mut store = Store::new(&engine, Host { seen: 0, most });
    let mut linker = Linker::new(&engine);
    linker
        .func_wrap(
            interrupt::HOST_MODULE,
            interrupt::FATAL_IMPORT,
            |mut caller: Caller<'_, Host>| {
                let host = caller.data_mut();
                host.seen += 1;
                i32::from(host.seen > host.most)
            },
        )
        .unwrap();
    linker
        .func_wrap("env", "main", |mut caller: Caller<'_, Host>| {
            caller.get_export("main").and_then(|main| main.into_func())
        })
        .unwrap();
    let instance = linker
        .instantiate(&mut store, &module)
        .expect("instantiate");
    (store, instance)
}

/// Runs `main` of a program that never ends by itself, and expects the host's no to end it.
fn is_stopped(wat: &str) {
    let bytes = instrumented(wat, &InterruptOptions::default()).bytes;
    let (mut store, instance) = start(&bytes, 3);
    let main = instance.get_func(&mut store, "main").expect("main");
    let error = main.call(&mut store, &[], &mut []).expect_err("it ended");
    let trap = error.downcast_ref::<wasmtime::Trap>();
    assert_eq!(trap, Some(&wasmtime::Trap::UnreachableCodeReached), "{wat}");
    assert_eq!(store.data().seen, 4, "{wat}");
}

#[test]
fn a_function_on_no_circle_is_entered_for_free() {
    assert_eq!(
        entries(
            r#"(module
                (func $leaf)
                (func $twice (call $leaf) (call $leaf))
                (func (export "main") (call $twice) (loop (call $leaf))))"#
        ),
        0
    );
}

#[test]
fn every_kind_of_circle_has_one_check() {
    let circles = [
        r#"(module (func $again (export "main") (call $again)))"#,
        r#"(module
            (func $ping (export "main") (call $pong))
            (func $pong (call $ping)))"#,
        r#"(module
            (type $t (func))
            (table 1 funcref)
            (elem (i32.const 0) $main)
            (func $main (export "main") (call_indirect (type $t) (i32.const 0))))"#,
        // The same type under another index.
        r#"(module
            (type $t (func))
            (type $same (func))
            (table 1 funcref)
            (elem (i32.const 0) $main)
            (func $main (export "main") (type $same) (call_indirect (type $t) (i32.const 0))))"#,
        r#"(module (func $again (export "main") (return_call $again)))"#,
        r#"(module
            (type $t (func))
            (table 1 funcref)
            (elem (i32.const 0) $main)
            (func $main (export "main") (return_call_indirect (type $t) (i32.const 0))))"#,
        // The function gets into the table while the program runs.
        r#"(module
            (type $t (func))
            (table $t 1 funcref)
            (elem declare func $main)
            (func $main (export "main")
              (table.set (i32.const 0) (ref.func $main))
              (return_call_indirect (type $t) (i32.const 0))))"#,
    ];
    for wat in circles {
        assert_eq!(entries(wat), 1, "{wat}");
    }
    // These need no stack, so nothing else ends them.
    for wat in [circles[4], circles[5], circles[6]] {
        is_stopped(wat);
    }
}

/// The host can put an exported function into a table that it can reach.
#[test]
fn an_exported_table_can_hold_every_exported_function() {
    let module = |table: &str| {
        format!(
            r#"(module
                (type $t (func))
                (table {table} 1 funcref)
                (func (export "main") (call_indirect (type $t) (i32.const 0))))"#
        )
    };
    assert_eq!(entries(&module("")), 0);
    assert_eq!(entries(&module(r#"(export "table")"#)), 1);
    assert_eq!(entries(&module(r#"(import "env" "table")"#)), 1);
}

/// The host can hand the program a function that the program exports, in every value that can be
/// one. The program can then put it into a table that the host doesn't reach.
#[test]
fn a_function_from_the_host_can_be_every_exported_one() {
    let module = |handed: &str, function: &str| {
        format!(
            r#"(module
                (type $t (func))
                {handed}
                (table 1 funcref)
                (func (export "main")
                  (table.set (i32.const 0) {function})
                  (return_call_indirect (type $t) (i32.const 0))))"#
        )
    };
    let answered = module(
        r#"(import "env" "main" (func $main (result funcref)))"#,
        "(call $main)",
    );
    assert_eq!(entries(&answered), 1);
    is_stopped(&answered);

    let none = "(ref.null func)";
    for (handed, function) in [
        (
            r#"(import "env" "held" (global $held funcref))"#,
            "(global.get $held)",
        ),
        (
            r#"(global $held (export "held") (mut funcref) (ref.null func))"#,
            "(global.get $held)",
        ),
        (
            r#"(func (export "take") (param funcref) (table.set (i32.const 0) (local.get 0)))"#,
            none,
        ),
        (r#"(import "env" "thrown" (tag (param funcref)))"#, none),
        (r#"(tag (export "thrown") (param funcref))"#, none),
    ] {
        assert_eq!(entries(&module(handed, function)), 1, "{handed}");
    }
    for handed in [
        r#"(import "env" "other" (func (param externref) (result externref)))"#,
        r#"(global (export "count") (mut i32) (i32.const 0))"#,
        "(func (param funcref))",
    ] {
        assert_eq!(entries(&module(handed, none)), 0, "{handed}");
    }
}

/// Every circle has a check when they share functions, and one check may do for several.
#[test]
fn circles_that_share_functions_are_all_checked() {
    let wat = r#"(module
        (func $a (export "main") (call $b) (call $c))
        (func $b (call $a) (call $d))
        (func $c (call $d) (call $c))
        (func $d (call $e))
        (func $e (call $b)))"#;
    let result = instrumented(wat, &InterruptOptions::default());
    assert!(result.stats.entries < 5, "{:?}", result.stats);
    let options = InterruptOptions::default();
    assert_eq!(interrupt::verify(&result.bytes, &options).unwrap(), None);
}

/// Each function calls the next one twice, which makes 2^40 calls without a loop or a circle.
#[test]
fn a_large_tree_of_calls_is_stopped() {
    let rows: String = (1..ROWS)
        .map(|row| format!("(func $f{row} (call $f{}) (call $f{}))\n", row - 1, row - 1))
        .collect();
    let wat = format!(
        r#"(module (func $f0) {rows} (func (export "main") (call $f{})))"#,
        ROWS - 1
    );
    let checks = entries(&wat);
    assert!(checks > 0 && checks <= ROWS / 5, "{checks} checks");
    is_stopped(&wat);
}

#[test]
fn loops_in_loops_and_in_unreachable_code_are_checked() {
    let nested = r#"(module (func (export "main") (loop (loop (br 1)))))"#;
    is_stopped(nested);
    let unreachable = r#"(module (func (export "main") (return) (loop (br 0))))"#;
    for (wat, loops) in [(nested, 2), (unreachable, 1)] {
        let result = instrumented(wat, &InterruptOptions::default());
        assert_eq!(result.stats.loops, loops);
    }
    // A call that is never made counts all the same.
    assert_eq!(
        entries(r#"(module (func $f (export "main") (return) (call $f)))"#),
        1
    );
}

/// The bytes of a check whose countdown is global 0 and whose host function is function 0.
fn checkpoint() -> Vec<u8> {
    let body = instrumented("(module (func (loop)))", &InterruptOptions::default()).bytes;
    let start = body
        .windows(3)
        .position(|bytes| bytes == [0x03, 0x40, 0x23])
        .expect("a loop with a check");
    body[start + 2..start + 26].to_vec()
}

/// `bytes` with its `which`th check overwritten by `nop`s.
fn without_check(bytes: &[u8], which: usize) -> Vec<u8> {
    let check = checkpoint();
    let mut out = bytes.to_vec();
    let at = bytes
        .windows(check.len())
        .enumerate()
        .filter(|(_, window)| *window == check)
        .nth(which)
        .expect("that many checks")
        .0;
    out[at..at + check.len()].fill(0x01);
    out
}

#[test]
fn a_loop_or_a_circle_without_its_check_is_found() {
    let options = InterruptOptions::default();
    let cases = [
        (r#"(module (func) (func (loop)))"#, 1, Place::Loop),
        (r#"(module (func (loop (loop))))"#, 0, Place::Loop),
        (r#"(module (func (return) (loop)))"#, 0, Place::Loop),
        (r#"(module (func) (func $f (call $f)))"#, 1, Place::Circle),
        (
            r#"(module (func $g) (func $f (call $g) (return_call $f)))"#,
            1,
            Place::Circle,
        ),
        (
            r#"(module (type $t (func)) (table 1 funcref) (elem (i32.const 0) $f)
                (func $f (call_indirect (type $t) (i32.const 0))))"#,
            0,
            Place::Circle,
        ),
    ];
    for (wat, function, place) in cases {
        let result = instrumented(wat, &options);
        assert_eq!(interrupt::verify(&result.bytes, &options).unwrap(), None);
        let checks = result.stats.loops + result.stats.entries;
        for check in 0..checks {
            let broken = without_check(&result.bytes, check as usize);
            let found = interrupt::verify(&broken, &options).unwrap();
            let found = found.unwrap_or_else(|| panic!("nothing in {wat}"));
            assert_eq!(found.place, place, "{wat}");
            let source = result.functions.source(found.function);
            assert_eq!(source, Some(function), "{wat}");
        }
    }
    // Two that call each other: either of them may be named.
    let pair = "(module (func $f (call $g)) (func $g (call $f)))";
    let result = instrumented(pair, &options);
    let broken = without_check(&result.bytes, 0);
    let found = interrupt::verify(&broken, &options).unwrap().unwrap();
    assert_eq!(found.place, Place::Circle);
}

const PAGE: usize = 65536;
/// Longer than one piece, and not a whole number of them.
const LONG: usize = 3 * PIECE + 4567;
const PIECE: usize = 1 << 20;
const PAGES: usize = 80;

fn moving(memory: &str) -> String {
    format!(
        r#"(module
            {memory}
            (data $d "0123456789")
            (func (export "fill") (param i32 i32 i32)
              (memory.fill (local.get 0) (local.get 1) (local.get 2)))
            (func (export "copy") (param i32 i32 i32)
              (memory.copy (local.get 0) (local.get 1) (local.get 2)))
            (func (export "fill sum") (param i32 i32 i32)
              (memory.fill (local.get 0) (local.get 1) (i32.add (local.get 2) (i32.const 0))))
            (func (export "copy sum") (param i32 i32 i32)
              (memory.copy (local.get 0) (local.get 1) (i32.add (local.get 2) (i32.const 0))))
            (func (export "init") (param i32 i32 i32)
              (memory.init $d (local.get 0) (local.get 1) (local.get 2)))
            (func (export "small") (memory.fill (i32.const 0) (i32.const 1) (i32.const 1024)))
            (func (export "large") (memory.fill (i32.const 0) (i32.const 1) (i32.const 1025))))"#
    )
}

fn own_memory() -> String {
    moving(&format!(r#"(memory (export "memory") {PAGES})"#))
}

fn call((store, instance): &mut (Store<Host>, Instance), name: &str, arguments: &[usize]) -> bool {
    let arguments: Vec<Val> = arguments
        .iter()
        .map(|argument| Val::I32(*argument as u32 as i32))
        .collect();
    let function = instance.get_func(&mut *store, name).expect("an export");
    function.call(&mut *store, &arguments, &mut []).is_ok()
}

fn bytes((store, instance): &mut (Store<Host>, Instance)) -> &mut [u8] {
    let memory = instance.get_memory(&mut *store, "memory").expect("memory");
    memory.data_mut(store)
}

/// With the length in a local, and with one that the instruction before computes.
const FILLS: [&str; 2] = ["fill", "fill sum"];
const COPIES: [&str; 2] = ["copy", "copy sum"];

/// `length` bytes from `to` on become a copy of those at `from`.
type Case = (usize, usize, usize);

#[test]
fn a_move_in_pieces_does_what_the_instruction_does() {
    let mut program = start(
        &instrumented(&own_memory(), &InterruptOptions::default()).bytes,
        u64::MAX,
    );
    let size = PAGES * PAGE;
    let lengths = [0, 1, 1024, 1025, PIECE - 1, PIECE, PIECE + 1, LONG];
    for length in lengths {
        let mut expected = vec![7u8; size];
        expected[5..5 + length].fill(0xab);
        for fill in FILLS {
            bytes(&mut program).fill(7);
            assert!(call(&mut program, fill, &[5, 0x12ab, length]));
            assert!(bytes(&mut program) == expected, "a {fill} of {length}");
        }
    }
    let copies: Vec<Case> = lengths
        .into_iter()
        .flat_map(|length| {
            let apart = length + 100;
            let near = [1, 1000, PIECE - 1, PIECE, PIECE + 1];
            let overlapping = near
                .into_iter()
                .flat_map(move |by| [(by, 0, length), (0, by, length)]);
            [
                (apart, 3, length),
                (3, apart.min(size - length), length),
                (9, 9, length),
            ]
            .into_iter()
            .chain(overlapping)
        })
        .filter(|(to, from, length)| to + length <= size && from + length <= size)
        .collect();
    for (to, from, length) in copies {
        let before: Vec<u8> = (0..size).map(|at| (at % 251) as u8).collect();
        let mut expected = before.clone();
        expected.copy_within(from..from + length, to);
        for copy in COPIES {
            bytes(&mut program).copy_from_slice(&before);
            assert!(call(&mut program, copy, &[to, from, length]));
            assert!(
                bytes(&mut program) == expected,
                "a {copy} of {length} from {from} to {to}"
            );
        }
    }
}

/// Nothing is written when a part of it would lie outside the memory, also when the end is past
/// 4 GiB.
#[test]
fn a_move_outside_the_memory_writes_nothing() {
    let mut program = start(
        &instrumented(&own_memory(), &InterruptOptions::default()).bytes,
        u64::MAX,
    );
    let size = PAGES * PAGE;
    let huge = u32::MAX as usize;
    let cases: [(&str, [usize; 3]); 12] = [
        ("fill", [size - LONG + 1, 1, LONG]),
        ("fill", [size + 1, 1, 0]),
        ("fill", [0, 1, size + 1]),
        ("fill", [1, 1, huge]),
        ("fill", [size - 10, 1, 1024]),
        ("copy", [size - LONG + 1, 0, LONG]),
        ("copy", [0, size - LONG + 1, LONG]),
        ("copy", [1, 0, huge]),
        ("copy", [0, 1, huge]),
        ("copy", [huge, 0, LONG]),
        ("copy", [0, huge, LONG]),
        ("copy", [0, size + 1, 0]),
    ];
    let both = |name: &str| [String::from(name), format!("{name} sum")];
    for (name, arguments) in cases {
        for name in both(name) {
            assert!(
                !call(&mut program, &name, &arguments),
                "{name} {arguments:?}"
            );
            assert!(
                bytes(&mut program).iter().all(|byte| *byte == 0),
                "{name} {arguments:?}"
            );
        }
    }
    for name in both("fill") {
        assert!(call(&mut program, &name, &[size, 1, 0]));
        assert!(call(&mut program, &name, &[0, 1, 0]));
        assert!(call(&mut program, &name, &[size - LONG, 1, LONG]));
    }
    for name in both("copy") {
        assert!(call(&mut program, &name, &[size, size, 0]));
        assert!(call(&mut program, &name, &[0, 0, 0]));
    }
}

/// At the usual interval the host is asked once for each piece.
#[test]
fn the_host_is_asked_between_the_pieces() {
    let options = InterruptOptions::default();
    let result = instrumented(&own_memory(), &options);
    // Two fills, two copies, the `memory.init` and the large constant.
    assert_eq!(result.stats.moves, 6);
    let long = 60 * PAGE;
    for (name, arguments) in [
        ("fill", [0, 1, long]),
        ("copy", [1, 0, long]),
        ("copy", [0, 1, long]),
    ] {
        let mut program = start(&result.bytes, u64::MAX);
        assert!(call(&mut program, name, &arguments));
        let pieces = long.div_ceil(PIECE) as u64;
        let seen = program.0.data().seen;
        assert!(
            (pieces - 1..=pieces).contains(&seen),
            "{name}: {seen} of {pieces}"
        );
        // A no after the first piece leaves the rest as it was.
        let mut program = start(&result.bytes, 1);
        assert!(!call(&mut program, "fill", &[0, 1, long]));
        let filled = bytes(&mut program)
            .iter()
            .filter(|byte| **byte == 1)
            .count();
        assert_eq!(filled, PIECE);
    }
    // Many short ones add up: 256 bytes count as one turn of a loop.
    let mut program = start(&result.bytes, u64::MAX);
    for _ in 0..1000 {
        assert!(call(&mut program, "fill", &[0, 1, 64 * 1024]));
    }
    let seen = program.0.data().seen;
    assert!((60..=70).contains(&seen), "{seen}");
}

/// A table can be filled a million entries at a time, so its entries count as well.
#[test]
fn what_a_table_moves_is_counted() {
    let wat = r#"(module
        (table $t 100000 funcref)
        (elem $e funcref (ref.null func))
        (func (export "fill") (param i32 i32 i32)
          (table.fill $t (i32.const 0) (ref.null func) (local.get 2)))
        (func (export "few") (table.fill $t (i32.const 0) (ref.null func) (i32.const 16))))"#;
    let result = instrumented(wat, &InterruptOptions::default());
    assert_eq!(result.stats.moves, 1);
    let mut program = start(&result.bytes, u64::MAX);
    for _ in 0..10 {
        assert!(call(&mut program, "fill", &[0, 0, 100_000]));
    }
    // 25,000 turns each, which is more than the countdown has.
    assert_eq!(program.0.data().seen, 10);
    assert!(!call(&mut program, "fill", &[0, 0, 100_001]));
}
