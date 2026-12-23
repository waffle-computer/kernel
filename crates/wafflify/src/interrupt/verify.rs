//! Looks for a loop or a circle of calls without a check in an instrumented module.
//!
//! This does not trust how the pass chose: it reads the checks from the module's bytes, and it
//! finds circles in another way, by taking away functions that call nobody who is left.

use super::calls::Calls;
use super::{FATAL_IMPORT, HOST_MODULE, InterruptError, InterruptOptions, Policy, code};
use crate::abi;
use alloc::format;
use alloc::string::String;
use alloc::vec;
use alloc::vec::Vec;
use wasmparser::{ExternalKind, KnownCustom, Name, Operator, Parser, Payload, TypeRef};

/// What has no check.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Place {
    Loop,
    Circle,
}

/// A place where a program could not be stopped, and the function it is in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Unchecked {
    pub function: u32,
    pub place: Place,
}

impl Unchecked {
    /// Names the function as `source` does, where it is function `function`.
    pub(super) fn refusal(self, source: &[u8], function: u32) -> InterruptError {
        let name = name(source, function).map_or(String::new(), |name| format!(" ({name})"));
        InterruptError::new(match self.place {
            Place::Loop => format!("function {function}{name} has a loop without a check"),
            Place::Circle => format!("function {function}{name} can call itself without a check"),
        })
    }
}

/// The checks as they stand in the module.
struct Checks {
    checkpoint: Vec<u8>,
    host_check: Vec<u8>,
    policy: Policy,
}

impl Checks {
    /// Whether the function checks in before its first instruction. A start function has the host
    /// check in front of it.
    fn at_entry(&self, code: &[u8]) -> bool {
        if self.policy == Policy::Entry {
            return code.starts_with(&self.host_check);
        }
        let code = code
            .strip_prefix(self.host_check.as_slice())
            .unwrap_or(code);
        code.starts_with(&self.checkpoint)
    }
}

/// The first loop or circle of calls in `bytes`, which the pass wrote with `options`, that has no
/// check.
pub fn verify(
    bytes: &[u8],
    options: &InterruptOptions,
) -> Result<Option<Unchecked>, InterruptError> {
    let calls = Calls::read(bytes, has_map(bytes)?)?;
    let checks = checks(bytes, options)?;
    let mut checked = Vec::with_capacity(calls.functions as usize);
    for payload in Parser::new(0).parse_all(bytes) {
        let Payload::CodeSectionEntry(body) = payload? else {
            continue;
        };
        let function = calls.imported + checked.len() as u32;
        let mut operators = body.get_operators_reader()?;
        checked.push(checks.at_entry(after(bytes, operators.original_position())));
        while !operators.eof() {
            let is_loop = matches!(operators.read()?, Operator::Loop { .. });
            let next = after(bytes, operators.original_position());
            if is_loop && !next.starts_with(&checks.checkpoint) {
                return Ok(Some(Unchecked {
                    function,
                    place: Place::Loop,
                }));
            }
        }
    }
    Ok(circle(&calls, &checked).map(|function| Unchecked {
        function: calls.imported + function,
        place: Place::Circle,
    }))
}

/// Whether the pass finished the fork transform's work on the module. It drops a map that the
/// program brought itself.
fn has_map(bytes: &[u8]) -> Result<bool, InterruptError> {
    for payload in Parser::new(0).parse_all(bytes) {
        if let Payload::CustomSection(reader) = payload?
            && reader.name() == abi::REWIND_MAP_SECTION
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn after(bytes: &[u8], position: u64) -> &[u8] {
    &bytes[position as usize..]
}

/// The bytes of the checks: the countdown is the module's last global, and the host's function is
/// an import.
fn checks(bytes: &[u8], options: &InterruptOptions) -> Result<Checks, InterruptError> {
    let mut globals = 0;
    let mut functions = 0;
    let mut fatal = None;
    for payload in Parser::new(0).parse_all(bytes) {
        match payload? {
            Payload::ImportSection(reader) => {
                for import in reader.into_imports() {
                    let import = import?;
                    match import.ty {
                        TypeRef::Global(_) => globals += 1,
                        TypeRef::Func(_) | TypeRef::FuncExact(_) => {
                            if import.module == HOST_MODULE && import.name == FATAL_IMPORT {
                                fatal = Some(functions);
                            }
                            functions += 1;
                        }
                        _ => {}
                    }
                }
            }
            Payload::GlobalSection(reader) => globals += reader.count(),
            _ => {}
        }
    }
    let (Some(fatal), Some(countdown)) = (fatal, globals.checked_sub(1)) else {
        return Err(InterruptError::new("the module has no checks"));
    };
    Ok(Checks {
        checkpoint: code::checkpoint(countdown, fatal, options.interval),
        host_check: code::host_check(fatal),
        policy: options.policy,
    })
}

/// A function that can come back to itself through functions without a check.
fn circle(calls: &Calls, checked: &[bool]) -> Option<u32> {
    let open = |node: &u32| !checked.get(*node as usize).copied().unwrap_or(false);
    let nodes = calls.nodes();
    let mut callers: Vec<Vec<u32>> = Vec::new();
    callers.resize_with(nodes as usize, Vec::new);
    let mut left = vec![0u32; nodes as usize];
    for node in (0..nodes).filter(open) {
        for callee in calls.of(node).iter().copied().filter(open) {
            callers[callee as usize].push(node);
            left[node as usize] += 1;
        }
    }
    let mut done: Vec<u32> = (0..nodes)
        .filter(open)
        .filter(|node| left[*node as usize] == 0)
        .collect();
    while let Some(node) = done.pop() {
        for caller in &callers[node as usize] {
            left[*caller as usize] -= 1;
            if left[*caller as usize] == 0 {
                done.push(*caller);
            }
        }
    }
    // Everybody who is left calls somebody who is left, so this way comes back to where it was.
    let stays = |node: &u32| left[*node as usize] > 0;
    let mut seen = vec![false; nodes as usize];
    let mut node = (0..nodes).find(stays)?;
    while !(seen[node as usize] && calls.is_function(node)) {
        seen[node as usize] = true;
        node = calls.of(node).iter().copied().find(stays)?;
    }
    Some(node)
}

/// The name of a function: from the name section, or else the one it is exported by.
fn name(bytes: &[u8], function: u32) -> Option<String> {
    let mut exported = None;
    for payload in Parser::new(0).parse_all(bytes).flatten() {
        match payload {
            Payload::ExportSection(reader) => {
                exported = reader
                    .into_iter()
                    .flatten()
                    .find(|export| export.kind == ExternalKind::Func && export.index == function)
                    .map(|export| String::from(export.name));
            }
            Payload::CustomSection(reader) => {
                let KnownCustom::Name(names) = reader.as_known() else {
                    continue;
                };
                let named = names.flatten().find_map(|names| in_names(names, function));
                if named.is_some() {
                    return named;
                }
            }
            _ => {}
        }
    }
    exported
}

fn in_names(names: Name<'_>, function: u32) -> Option<String> {
    let Name::Function(names) = names else {
        return None;
    };
    names
        .into_iter()
        .flatten()
        .find(|name| name.index == function)
        .map(|name| String::from(name.name))
}
