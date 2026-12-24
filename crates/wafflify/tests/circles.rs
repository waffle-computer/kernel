//! Circles of calls in programs drawn by chance. The drawing knows every call, so nothing here reads
//! calls from a module: the pass and `verify` share one reader, and would both miss what it misses.

mod common;

use std::ops::Range;
use wafflify::interrupt::{self, InterruptOptions};
use wasmparser::{Operator, Parser, Payload, TypeRef};

const PROGRAMS: u32 = 3000;
const FUNCTIONS: usize = 12;
/// Function `n` has type `n % 3`. The module has each type twice.
const TYPES: [&str; 3] = ["", "(param i32)", "(result i32)"];
/// The instructions of a check.
const CHECK_OPERATORS: usize = 14;

/// Numbers that are the same in every run.
struct Chance(u64);

impl Chance {
    fn below(&mut self, limit: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % limit as u64) as usize
    }
}

struct Drawn {
    wat: String,
    /// The functions that each function can call, one bit for each.
    calls: [u32; FUNCTIONS],
}

fn draw(chance: &mut Chance) -> Drawn {
    let is_open = chance.below(2) == 0;
    let mut around = match (is_open, chance.below(2)) {
        (true, 0) => r#"(import "env" "hand" (func (result funcref))) (table 1 funcref)"#,
        (true, _) => r#"(table (export "table") 1 funcref)"#,
        _ => "(table 1 funcref)",
    }
    .to_string();
    let mut held = 0_u32;
    let mut names_one = String::new();
    for function in 0..FUNCTIONS {
        let (text, is_held) = match chance.below(6) {
            0 => (format!("(elem (i32.const 0) $f{function})"), true),
            1 => (format!("(elem funcref (ref.func $f{function}))"), true),
            2 => (format!("(global funcref (ref.func $f{function}))"), true),
            3 => {
                names_one += &format!("(drop (ref.func $f{function}))");
                (
                    format!("(export \"e{function}\" (func $f{function}))"),
                    true,
                )
            }
            4 => (
                format!("(export \"e{function}\" (func $f{function}))"),
                is_open,
            ),
            _ => (String::new(), false),
        };
        around += &text;
        held |= u32::from(is_held) << function;
    }
    let mut calls = [0; FUNCTIONS];
    for (function, reached) in calls.iter_mut().enumerate() {
        let own = function % TYPES.len();
        let mut body = if function == 0 {
            names_one.clone()
        } else {
            String::new()
        };
        for _ in 0..chance.below(4) {
            let is_last = chance.below(3) == 0;
            let callee = if is_last {
                own + TYPES.len() * chance.below(FUNCTIONS / TYPES.len())
            } else {
                chance.below(FUNCTIONS)
            };
            let ty = callee % TYPES.len();
            let argument = if ty == 1 { "(i32.const 0)" } else { "" };
            let last = if is_last { "return_" } else { "" };
            let call = if chance.below(2) == 0 {
                *reached |= 1 << callee;
                format!("({last}call $f{callee} {argument})")
            } else {
                let of_type = (0..FUNCTIONS).filter(|other| other % TYPES.len() == ty);
                *reached |= held & of_type.map(|other| 1 << other).sum::<u32>();
                let index = ty + TYPES.len() * chance.below(2);
                format!("({last}call_indirect (type {index}) {argument} (i32.const 0))")
            };
            body += &if ty == 2 && !is_last {
                format!("(drop {call})")
            } else {
                call
            };
        }
        let result = if own == 2 { "(i32.const 1)" } else { "" };
        around += &format!("(func $f{function} {} {body} {result})", TYPES[own]);
    }
    let types: String = TYPES
        .iter()
        .map(|ty| format!("(type (func {ty}))"))
        .collect();
    Drawn {
        wat: format!("(module {types} {types} {around})"),
        calls,
    }
}

/// Where the check at the entry of each drawn function is.
fn checks(result: &interrupt::Instrumented) -> [Option<Range<usize>>; FUNCTIONS] {
    let mut found = [const { None }; FUNCTIONS];
    let mut index = 0;
    let mut imported = 0;
    for payload in Parser::new(0).parse_all(&result.bytes) {
        match payload.expect("parse") {
            Payload::ImportSection(reader) => {
                for import in reader.into_imports() {
                    index += u32::from(matches!(import.unwrap().ty, TypeRef::Func(_)));
                }
                // The host's question is the pass's own.
                imported = index - 1;
            }
            Payload::CodeSectionEntry(body) => {
                let source = result.functions.source(index);
                index += 1;
                let mut operators = body.get_operators_reader().unwrap();
                let start = operators.original_position() as usize;
                let first = operators.read().unwrap();
                let Some(source) = source.filter(|_| matches!(first, Operator::GlobalGet { .. }))
                else {
                    continue;
                };
                for _ in 1..CHECK_OPERATORS {
                    operators.read().unwrap();
                }
                let end = operators.original_position() as usize;
                found[(source - imported) as usize] = Some(start..end);
            }
            _ => {}
        }
    }
    found
}

/// Whether a function without a check can come back to itself through others without one.
fn has_circle(calls: &[u32; FUNCTIONS], checked: impl Fn(usize) -> bool) -> bool {
    let free: u32 = (0..FUNCTIONS)
        .filter(|at| !checked(*at))
        .map(|at| 1 << at)
        .sum();
    let mut reached = calls.map(|callees| callees & free);
    for via in 0..FUNCTIONS {
        for from in 0..FUNCTIONS {
            if reached[from] >> via & 1 == 1 {
                reached[from] |= reached[via];
            }
        }
    }
    (0..FUNCTIONS).any(|at| free & reached[at] & 1 << at != 0)
}

#[test]
fn every_circle_of_a_drawn_program_has_a_check() {
    let options = InterruptOptions::default();
    let mut chance = Chance(0x9e37_79b9_7f4a_7c15);
    let (mut opened, mut closed) = (0, 0);
    for _ in 0..PROGRAMS {
        let Drawn { wat, calls } = draw(&mut chance);
        let result =
            interrupt::instrument(&common::module(&wat), &options, &[]).expect("instrument");
        let checks = checks(&result);
        assert!(!has_circle(&calls, |at| checks[at].is_some()), "{wat}");
        for (without, check) in checks.iter().enumerate() {
            let Some(check) = check else { continue };
            let mut broken = result.bytes.clone();
            broken[check.clone()].fill(0x01);
            let is_open = has_circle(&calls, |at| at != without && checks[at].is_some());
            let found = interrupt::verify(&broken, &options).unwrap();
            assert_eq!(
                found.is_some(),
                is_open,
                "without the check of {without}: {wat}"
            );
            if is_open { opened += 1 } else { closed += 1 }
        }
    }
    // Both happen often, so the comparison says something.
    assert!(
        opened > 500 && closed > 50,
        "{opened} circles, {closed} other checks"
    );
}
