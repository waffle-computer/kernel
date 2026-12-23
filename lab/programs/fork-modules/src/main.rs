//! What is in the module that lets a program fork, and how small a part of it could be.
//!
//! Usage: `fork-modules PROGRAM.wasm OUT_PREFIX [ORDINALS_FILE]`. The program is a prepared one. `ORDINALS_FILE` has the
//! numbers of the functions that were on the stack in real forks. It writes `OUT_PREFIX.all.wasm`, `.direct.wasm` (without
//! calls through a table) and `.seen.wasm`, and prints one line of JSON.
//!
//! Usage: `fork-modules split PROGRAM.wasm ORDINALS_FILE USUAL.wasm REST.wasm`. The first module has the copies of those
//! functions, and the second has all others.
use std::collections::{BTreeMap, BTreeSet};
use std::error::Error;
use std::time::Instant;
use wafflify::lazy::{SynthesisOptions, TargetOrdinals, synthesize_companion};
use wafflify::rewind_map::{ClosureKind, RewindMap};
use wasmparser::{ElementItems, ExternalKind, Operator, Parser, Payload, TypeRef};

/// Who calls whom.
#[derive(Default)]
struct Calls {
    direct: BTreeMap<u32, BTreeSet<u32>>,
    /// The types that a function calls through a table.
    through_table: BTreeMap<u32, BTreeSet<u32>>,
    /// The functions in a table, by type.
    in_table: BTreeMap<u32, BTreeSet<u32>>,
    body_bytes: BTreeMap<u32, usize>,
    start: Option<u32>,
}

fn read(wasm: &[u8]) -> Result<Calls, Box<dyn Error>> {
    let mut calls = Calls::default();
    let mut types: Vec<u32> = Vec::new();
    let mut imported = 0;
    let mut next = 0;
    let mut members: Vec<u32> = Vec::new();
    for payload in Parser::new(0).parse_all(wasm) {
        match payload? {
            Payload::ImportSection(section) => {
                for import in section.into_imports() {
                    if let TypeRef::Func(at) = import?.ty {
                        types.push(at);
                    }
                }
                imported = types.len() as u32;
            }
            Payload::FunctionSection(section) => {
                for at in section {
                    types.push(at?);
                }
            }
            Payload::ExportSection(section) => {
                for export in section {
                    let export = export?;
                    if export.kind == ExternalKind::Func && export.name == "_start" {
                        calls.start = Some(export.index);
                    }
                }
            }
            Payload::ElementSection(section) => {
                for element in section {
                    if let ElementItems::Functions(functions) = element?.items {
                        for function in functions {
                            members.push(function?);
                        }
                    }
                }
            }
            Payload::CodeSectionEntry(body) => {
                let function = imported + next;
                next += 1;
                calls
                    .body_bytes
                    .insert(function, (body.range().end - body.range().start) as usize);
                for operator in body.get_operators_reader()? {
                    note(&mut calls, function, &operator?);
                }
            }
            _ => {}
        }
    }
    for function in members {
        let at = types[function as usize];
        calls.in_table.entry(at).or_default().insert(function);
    }
    Ok(calls)
}

fn note(calls: &mut Calls, from: u32, operator: &Operator<'_>) {
    match operator {
        Operator::Call { function_index: to } | Operator::ReturnCall { function_index: to } => {
            calls.direct.entry(from).or_default().insert(*to);
        }
        Operator::CallIndirect { type_index, .. }
        | Operator::ReturnCallIndirect { type_index, .. } => {
            calls
                .through_table
                .entry(from)
                .or_default()
                .insert(*type_index);
        }
        _ => {}
    }
}

/// The functions that reach `leaf` by direct calls alone.
fn reach_directly(calls: &Calls, leaf: u32) -> BTreeSet<u32> {
    let mut callers: BTreeMap<u32, Vec<u32>> = BTreeMap::new();
    for (from, targets) in &calls.direct {
        for to in targets {
            callers.entry(*to).or_default().push(*from);
        }
    }
    let mut reached = BTreeSet::from([leaf]);
    let mut left = vec![leaf];
    while let Some(function) = left.pop() {
        for &caller in callers.get(&function).into_iter().flatten() {
            if reached.insert(caller) {
                left.push(caller);
            }
        }
    }
    reached
}

struct Part {
    functions: usize,
    bytes: usize,
    ms: f64,
}
fn make(wasm: &[u8], ordinals: &[u32], path: &str) -> Result<Part, Box<dyn Error>> {
    let from = Instant::now();
    let made = synthesize_companion(
        wasm,
        TargetOrdinals::Subset(ordinals),
        &SynthesisOptions::default(),
    )
    .map_err(|error| error.message)?;
    let ms = from.elapsed().as_secs_f64() * 1000.0;
    std::fs::write(path, &made.bytes)?;
    Ok(Part {
        functions: ordinals.len(),
        bytes: made.bytes.len(),
        ms,
    })
}

fn numbers_in(path: &str) -> Result<BTreeSet<u32>, Box<dyn Error>> {
    let mut numbers = BTreeSet::new();
    for word in std::fs::read_to_string(path)?.split_whitespace() {
        numbers.insert(word.parse()?);
    }
    Ok(numbers)
}

fn split([program, usual, first, second]: &[String; 4]) -> Result<(), Box<dyn Error>> {
    let wasm = std::fs::read(program)?;
    let usual = numbers_in(usual)?;
    let map = RewindMap::extract(&wasm).map_err(|error| format!("{error}"))?;
    let (first_part, second_part): (Vec<u32>, Vec<u32>) = (0u32..)
        .zip(&map.closures)
        .filter(|(_, entry)| entry.kind == ClosureKind::Lazy)
        .map(|(ordinal, _)| ordinal)
        .partition(|ordinal| usual.contains(ordinal));
    if first_part.len() != usual.len() {
        return Err("the list has functions that the program has no copies of".into());
    }
    make(&wasm, &first_part, first)?;
    make(&wasm, &second_part, second)?;
    Ok(())
}

fn main() -> Result<(), Box<dyn Error>> {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    if let [mode, rest @ ..] = arguments.as_slice()
        && mode == "split"
    {
        return split(rest.try_into().map_err(|_| "split needs four paths")?);
    }
    let [program, prefix, rest @ ..] = arguments.as_slice() else {
        return Err("usage: fork-modules PROGRAM.wasm OUT_PREFIX [ORDINALS_FILE]".into());
    };
    let wasm = std::fs::read(program)?;
    let calls = read(&wasm)?;
    let map = RewindMap::extract(&wasm).map_err(|error| format!("{error}"))?;
    let lazy: BTreeMap<u32, u32> = (0u32..)
        .zip(&map.closures)
        .filter(|(_, entry)| entry.kind == ClosureKind::Lazy)
        .map(|(ordinal, entry)| (entry.final_func_idx, ordinal))
        .collect();
    let through = reach_directly(&calls, map.leaf_fidx);
    let direct: Vec<u32> = lazy
        .iter()
        .filter(|(function, _)| through.contains(function))
        .map(|(_, &ordinal)| ordinal)
        .collect();
    let all: Vec<u32> = lazy.values().copied().collect();
    let size_of = |ordinals: &[u32]| -> usize {
        ordinals
            .iter()
            .map(|&ordinal| calls.body_bytes[&map.closures[ordinal as usize].final_func_idx])
            .sum()
    };
    let mut parts = vec![("all", all), ("direct", direct)];
    if let Some(path) = rest.first() {
        parts.push(("seen", numbers_in(path)?.into_iter().collect()));
    }
    let mut fields = Vec::new();
    for (name, ordinals) in &parts {
        let part = make(&wasm, ordinals, &format!("{prefix}.{name}.wasm"))?;
        fields.push(format!(
            "\"{name}\":{{\"functions\":{},\"originalBytes\":{},\"bytes\":{},\"nativeMs\":{:.1}}}",
            part.functions,
            size_of(ordinals),
            part.bytes,
            part.ms
        ));
    }
    println!(
        "{{\"program\":\"{program}\",\"functions\":{},\"codeBytes\":{},\"typesThroughTable\":{},{}}}",
        calls.body_bytes.len(),
        calls.body_bytes.values().sum::<usize>(),
        calls.in_table.len(),
        fields.join(",")
    );
    Ok(())
}
