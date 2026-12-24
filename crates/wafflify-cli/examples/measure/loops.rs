//! Read normal-path branch hints and rewind-body mode tests before interrupt splicing. A copy's
//! mode-test `if` containing a dispatch table or collapsed route branch routes a rewind. A
//! post-call test captures, a catch guard traps.
use super::Result;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use wafflify::abi::{COMPANION_COPY_EXPORT_PREFIX, COMPANION_MAIN_MODULE, GET_I32_EXPORT};
use wafflify::lazy::{SynthesisOptions, TargetOrdinals, synthesize_companion};
use wafflify::rewind_map::{ClosureKind, NumericType, RewindMap};
use wafflify::{Processed, Transformed};
use wasmparser::{
    ExternalKind, FunctionBody, KnownCustom, Name, Operator, Parser, Payload, TypeRef,
};

const RANKED: usize = 6;
const TRACKED: [&str; 3] = ["evaltree", "_PyEval_EvalFrameDefault", "cmd_pack_objects"];

#[derive(Default, Copy, Clone)]
struct Counts {
    sites: usize,
    dispatch: usize,
}

#[derive(Default)]
struct Function {
    mode_tests: usize,
    loop_tests: usize,
    hottest: Counts,
}

#[derive(Default)]
enum Kind {
    #[default]
    Block,
    Loop,
    Conditional,
    Test,
}

#[derive(Default)]
struct Frame {
    kind: Kind,
    counts: Counts,
    table: bool,
    branch: bool,
    call: bool,
    trap: bool,
    after_call: bool,
}

impl Frame {
    // Follow the first site-bearing chain of blocks and try_tables. Dispatch inside
    // a conditional or nested loop is not mandatory on each outer iteration.
    fn finish(self, parent: &mut Frame, hottest: &mut Counts) {
        if matches!(self.kind, Kind::Test) {
            let route = self.table || (self.branch && !self.call && !self.trap && !self.after_call);
            parent.counts.dispatch += usize::from(route && parent.counts.sites == 0);
            parent.counts.sites += usize::from(!route && !self.trap);
            return;
        }
        if matches!(self.kind, Kind::Loop) && self.counts.sites > hottest.sites {
            *hottest = self.counts;
        }
        // A generated route block closes immediately before the site it targets.
        if matches!(self.kind, Kind::Block) && parent.counts.sites == 0 {
            parent.counts.dispatch += self.counts.dispatch;
        }
        parent.counts.sites += self.counts.sites;
    }
}

fn scan_normal(body: FunctionBody<'_>, tests: &[u64], function: &mut Function) -> Result<()> {
    let mut stack = vec![Kind::Block];
    let mut loops = 0usize;
    let mut tests = tests.iter().copied().peekable();
    for op in body.get_operators_reader()?.into_iter_with_offsets() {
        let (op, offset) = op?;
        let test = tests.next_if_eq(&(offset - body.range().start)).is_some();
        if test {
            function.mode_tests += 1;
            function.loop_tests += usize::from(loops > 0);
        }
        let in_block = stack.len() > 1;
        match op {
            Operator::Loop { .. } => {
                loops += 1;
                stack.push(Kind::Loop);
            }
            Operator::Block { .. } | Operator::TryTable { .. } => stack.push(Kind::Block),
            Operator::If { .. } => stack.push(if test { Kind::Test } else { Kind::Conditional }),
            Operator::End if in_block => {
                let child = stack.pop().unwrap();
                loops -= usize::from(matches!(child, Kind::Loop));
            }
            _ => {}
        }
    }
    if tests.next().is_some() {
        return Err("unmatched mode-test hint".into());
    }
    Ok(())
}

fn scan_rewind(
    body: FunctionBody<'_>,
    mode_global: u32,
    mode_getter: Option<(u32, i32)>,
    function: &mut Function,
) -> Result<()> {
    let mut stack = vec![Frame::default()];
    let mut hottest = Counts::default();
    let mut saw_mode = false;
    let mut prev_was_call = false;
    let mut mode_after_call = false;
    let mut prev_const: Option<i32> = None;
    let mut prev_const_after_call = false;
    for op in body.get_operators_reader()? {
        let op = op?;
        let is_mode_if = saw_mode && matches!(op, Operator::If { .. });
        let after_call = mode_after_call;
        if let Operator::GlobalGet { global_index } = op
            && mode_getter.is_none()
            && global_index == mode_global
        {
            saw_mode = true;
            mode_after_call = prev_was_call;
            prev_was_call = false;
            prev_const = None;
            continue;
        }
        if let Operator::I32Const { value } = op
            && mode_getter.is_some()
        {
            saw_mode = false;
            prev_const = Some(value);
            prev_const_after_call = prev_was_call;
            prev_was_call = false;
            continue;
        }
        if let Operator::Call { function_index } = op
            && let Some((getter, slot)) = mode_getter
            && function_index == getter
            && prev_const == Some(slot)
        {
            saw_mode = true;
            mode_after_call = prev_const_after_call;
            prev_was_call = false;
            prev_const = None;
            continue;
        }
        saw_mode = false;
        prev_const = None;
        prev_was_call = matches!(op, Operator::Call { .. } | Operator::CallIndirect { .. });
        let in_block = stack.len() > 1;
        let frame = stack.last_mut().ok_or("invalid control stack")?;
        let kind = match op {
            Operator::Loop { .. } => Kind::Loop,
            Operator::Block { .. } | Operator::TryTable { .. } => Kind::Block,
            Operator::If { .. } if is_mode_if => Kind::Test,
            Operator::If { .. } => Kind::Conditional,
            Operator::BrTable { .. } => {
                frame.table = true;
                continue;
            }
            Operator::Br { .. } => {
                frame.branch = true;
                continue;
            }
            Operator::Call { .. } | Operator::CallIndirect { .. } => {
                frame.call = true;
                continue;
            }
            Operator::Unreachable => {
                frame.trap = true;
                continue;
            }
            Operator::End if in_block => {
                let child = stack.pop().unwrap();
                child.finish(stack.last_mut().unwrap(), &mut hottest);
                continue;
            }
            _ => continue,
        };
        stack.push(Frame {
            kind,
            after_call: is_mode_if && after_call,
            ..Default::default()
        });
    }
    if hottest.sites > function.hottest.sites {
        function.hottest = hottest;
    }
    Ok(())
}

fn exported_func_index(
    exports: wasmparser::ExportSectionReader<'_>,
    name: &str,
) -> Result<Option<u32>> {
    for export in exports {
        let export = export?;
        if export.kind == ExternalKind::Func && export.name == name {
            return Ok(Some(export.index));
        }
    }
    Ok(None)
}

fn first_global_get(body: FunctionBody<'_>) -> Result<Option<u32>> {
    for op in body.get_operators_reader()? {
        if let Operator::GlobalGet { global_index } = op? {
            return Ok(Some(global_index));
        }
    }
    Ok(None)
}

fn find_state_func(bytes: &[u8]) -> Result<u32> {
    for payload in Parser::new(0).parse_all(bytes) {
        let Payload::ExportSection(exports) = payload? else {
            continue;
        };
        if let Some(index) = exported_func_index(exports, wafflify::abi::STATE_EXPORT)? {
            return Ok(index);
        }
    }
    Err("missing __wafflify_state export".into())
}

fn find_state_body<'a>(bytes: &'a [u8], imports: u32, state_func: u32) -> Result<FunctionBody<'a>> {
    let mut next = imports;
    for payload in Parser::new(0).parse_all(bytes) {
        let Payload::CodeSectionEntry(body) = payload? else {
            continue;
        };
        if next == state_func {
            return Ok(body);
        }
        next += 1;
    }
    Err("missing __wafflify_state body".into())
}

fn mode_global_index(bytes: &[u8], imports: u32) -> Result<u32> {
    let state_func = find_state_func(bytes)?;
    let body = find_state_body(bytes, imports, state_func)?;
    first_global_get(body)?.ok_or_else(|| "missing __wafflify_state global.get".into())
}

fn names(bytes: &[u8]) -> Result<BTreeMap<u32, &str>> {
    let mut names = BTreeMap::new();
    for payload in Parser::new(0).parse_all(bytes) {
        let Payload::CustomSection(section) = payload? else {
            continue;
        };
        let KnownCustom::Name(reader) = section.as_known() else {
            continue;
        };
        for entry in reader {
            let Name::Function(map) = entry? else {
                continue;
            };
            for name in map {
                let name = name?;
                names.insert(name.index, name.name);
            }
        }
    }
    Ok(names)
}

pub(super) fn hot_functions(
    input: &[u8],
    fork: &Transformed,
    processed: &Processed,
    imports: u32,
) -> Result<Vec<Value>> {
    let names = names(input)?;
    let mode_global = mode_global_index(&fork.bytes, imports)?;
    let mut rows = BTreeMap::<u32, Function>::new();
    let mut next = imports;
    let mut hints = fork.hints.iter().peekable();
    for payload in Parser::new(0).parse_all(&fork.bytes) {
        let Payload::CodeSectionEntry(body) = payload? else {
            continue;
        };
        let index = next;
        next += 1;
        let hint = hints.next_if(|row| row.function == index);
        if fork.stats.is_rewind_function(index) {
            if hint.is_some() {
                return Err("unexpected branch hint on rewind function".into());
            }
            let Some(source) = fork.functions.source(index) else {
                continue;
            };
            scan_rewind(body, mode_global, None, rows.entry(source).or_default())?;
            continue;
        }
        let Some(hint) = hint else {
            continue;
        };
        let source = fork
            .functions
            .source(index)
            .ok_or("mode test without a source")?;
        let tests: Vec<_> = hint
            .hints
            .iter()
            .map(|h| u64::from(h.branch_func_offset))
            .collect();
        scan_normal(body, &tests, rows.entry(source).or_default())?;
    }
    if hints.next().is_some() {
        return Err("unmatched hinted function".into());
    }
    scan_lazy_companion(fork, processed, imports, &mut rows)?;
    let mut ranked: Vec<_> = rows.into_iter().collect();
    ranked.sort_by_key(|(_, f)| std::cmp::Reverse((f.loop_tests, f.mode_tests)));
    let mut result = Vec::new();
    for (rank, (index, f)) in ranked.into_iter().enumerate() {
        let name = names.get(&index).copied().unwrap_or_default();
        if rank >= RANKED && !TRACKED.contains(&name) {
            continue;
        }
        result.push(json!({
            "function": index, "name": name, "modeTests": f.mode_tests, "inLoops": f.loop_tests,
            "hottestLoopSites": f.hottest.sites,
            "routingChecksPerIteration": (f.hottest.sites > 0).then_some(f.hottest.dispatch),
        }));
    }
    Ok(result)
}

fn scan_lazy_companion(
    fork: &Transformed,
    processed: &Processed,
    before_imports: u32,
    rows: &mut BTreeMap<u32, Function>,
) -> Result<()> {
    let map = RewindMap::extract(&processed.bytes).map_err(|error| error.to_string())?;
    if !map
        .closures
        .iter()
        .any(|entry| matches!(entry.kind, ClosureKind::Lazy))
    {
        return Ok(());
    }
    let companion = synthesize_companion(
        &processed.bytes,
        TargetOrdinals::All,
        &SynthesisOptions::default(),
    )
    .map_err(|error| error.to_string())?;
    let i32_accessors = &map.accessors[NumericType::I32 as usize];
    let mode_slot = i32_accessors
        .get_globals
        .iter()
        .position(|&global| global == map.mode_global)
        .ok_or("mode global missing from i32 accessors")? as i32;
    let added_functions = map.imported_functions - before_imports + processed.interrupt.helpers;
    let mut comp_imports = 0u32;
    let mut getter_fidx = None;
    let mut copy_exports = BTreeMap::<u32, usize>::new();
    let mut next_body = 0u32;
    for payload in Parser::new(0).parse_all(&companion.bytes) {
        match payload? {
            Payload::ImportSection(reader) => {
                for import in reader.into_imports() {
                    let import = import?;
                    if !matches!(import.ty, TypeRef::Func(_)) {
                        continue;
                    }
                    if import.module == COMPANION_MAIN_MODULE && import.name == GET_I32_EXPORT {
                        getter_fidx = Some(comp_imports);
                    }
                    comp_imports += 1;
                }
                next_body = comp_imports;
            }
            Payload::ExportSection(reader) => {
                for export in reader {
                    let export = export?;
                    if export.kind == ExternalKind::Func
                        && let Some(ordinal) =
                            export.name.strip_prefix(COMPANION_COPY_EXPORT_PREFIX)
                        && let Ok(ordinal) = ordinal.parse::<usize>()
                    {
                        copy_exports.insert(export.index, ordinal);
                    }
                }
            }
            Payload::CodeSectionEntry(body) => {
                let index = next_body;
                next_body += 1;
                let Some(&ordinal) = copy_exports.get(&index) else {
                    continue;
                };
                let final_fidx = map.closures[ordinal].final_func_idx;
                let Some(source) = fork.functions.source(final_fidx - added_functions) else {
                    continue;
                };
                let getter = getter_fidx.ok_or("companion missing i32 getter import")?;
                scan_rewind(
                    body,
                    map.mode_global,
                    Some((getter, mode_slot)),
                    rows.entry(source).or_default(),
                )?;
            }
            _ => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use wafflify::{ProcessOptions, fork_transform, process};

    #[test]
    fn counts_merged_dispatch_and_both_normal_capture_forms() {
        let input = wat::parse_str(
            r#"(module
            (import "wafflify" "suspend" (func $s (param i32 i32) (result i32)))
            (memory 1)
            (func $evaltree (export "_start")
              loop block
                i32.const 0 i32.const 0 call $s drop
                i32.const 0 i32.const 0 call $s drop
              end end))"#,
        )
        .unwrap();
        for compact in [0, 500] {
            let mut options = ProcessOptions::default();
            options.transform.compact_captures_up_to = compact;
            let fork = fork_transform(&input, &options).unwrap();
            let output = process(&input, &options).unwrap();
            let before = super::super::bodies(&fork.bytes).unwrap();
            assert_eq!(
                super::super::rewind_sizes(&before, before.imports, &fork.stats),
                (
                    fork.stats.largest_rewind_body_bytes,
                    fork.stats.rewind_bodies_over_cutoff as usize
                )
            );
            let rows = hot_functions(&input, &fork, &output, before.imports).unwrap();
            assert_eq!(rows[0]["modeTests"], 2);
            assert_eq!(rows[0]["routingChecksPerIteration"], 1);
        }
    }
}
