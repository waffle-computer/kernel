//! The module: each section copied, or rewritten in the TypeScript rewriter's encoding, in the
//! standard section order.

use super::bulk::{self, Places};
use super::code::{self, Context, Helpers, Prologue, op};
use super::notes::{self, Notes};
use super::{
    FATAL_IMPORT, HOST_MODULE, InterruptError, InterruptOptions, InterruptStats, Policy, Profile,
    WAIT32_IMPORT, WAIT64_IMPORT,
};
use super::{signatures, types};
use crate::abi;
use crate::functions::FunctionMap;
use crate::hints::{self, FunctionHints};
use crate::rewind_map::{FinalizeParams, MapPolicy, MapProfile, RewindMapDraft, non_hole_runs};
use alloc::borrow::Cow;
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;
use core::ops::Range;
use wasm_encoder::{CustomSection, Encode, Section};
use wasmparser::{BinaryReader, FunctionBody, MemoryType, RefType, TypeRef, ValType};

/// Section ids.
mod id {
    pub const CUSTOM: u8 = 0;
    pub const TYPE: u8 = 1;
    pub const IMPORT: u8 = 2;
    pub const FUNCTION: u8 = 3;
    pub const TABLE: u8 = 4;
    pub const MEMORY: u8 = 5;
    pub const GLOBAL: u8 = 6;
    pub const EXPORT: u8 = 7;
    pub const START: u8 = 8;
    pub const ELEMENT: u8 = 9;
    pub const CODE: u8 = 10;
    pub const DATA: u8 = 11;
    pub const DATA_COUNT: u8 = 12;
    pub const TAG: u8 = 13;
    /// One past the largest id.
    pub const SLOTS: usize = 14;
}

/// The order sections are written in.
const ORDER: [u8; 13] = [
    id::TYPE,
    id::IMPORT,
    id::FUNCTION,
    id::TABLE,
    id::MEMORY,
    id::TAG,
    id::GLOBAL,
    id::EXPORT,
    id::START,
    id::ELEMENT,
    id::DATA_COUNT,
    id::CODE,
    id::DATA,
];

const HEADER_BYTES: usize = 8;
const FUNC_TYPE: u8 = 0x60;
const I32: u8 = 0x7f;
const I64: u8 = 0x7e;
const FUNCREF: u8 = 0x70;
const LIMITS_HAS_MAX: u8 = 0x01;
const MUTABLE: u8 = 1;
/// External kinds, in imports and exports; exports past the tag kind are refused.
const KIND_FUNCTION: u8 = 0;
const KIND_TABLE: u8 = 1;
const KIND_GLOBAL: u8 = 3;
const KIND_TAG: u8 = 4;
/// The one memory a supervised thread imports, shared and with a maximum.
const ENV_MODULE: &str = "env";
const MEMORY_IMPORT: &str = "memory";
/// Element segment flags: bit 0 passive or declarative, bit 1 explicit table (or declarative
/// when passive), bit 2 expressions.
const ELEMENT_PASSIVE: u32 = 1;
const ELEMENT_TABLE: u32 = 2;
const ELEMENT_EXPRESSIONS: u32 = 4;
const ELEMENT_FLAGS_LAST: u32 = 7;
const ELEMENT_KIND_FUNCREF: u8 = 0;
/// Data segment flags: active in memory 0, passive, active with a memory index.
const DATA_PASSIVE: u32 = 1;
const DATA_ACTIVE_MEMORY: u32 = 2;
/// Linking metadata the pass refuses rather than drops.
const LINKING: &str = "linking";
const DYLINK: &str = "dylink";
const DYLINK_PREFIX: &str = "dylink.";
const RELOC_PREFIX: &str = "reloc.";
/// Parameters of the supervised wait imports, and the local that holds a wait's result.
const WAIT_PARAMETERS: u32 = 4;

/// The input's sections, by id.
struct Input<'a> {
    bytes: &'a [u8],
    ranges: [Option<Range<usize>>; id::SLOTS],
}

impl<'a> Input<'a> {
    fn read(bytes: &'a [u8]) -> Result<Input<'a>, InterruptError> {
        let mut reader = BinaryReader::new(bytes, 0);
        reader.read_bytes(HEADER_BYTES)?;
        let mut ranges: [Option<Range<usize>>; id::SLOTS] = Default::default();
        while !reader.eof() {
            let section = reader.read_u8()?;
            let length = reader.read_var_u32()? as usize;
            let start = reader.original_position() as usize;
            let data = reader.read_bytes(length)?;
            if section == id::CUSTOM {
                refuse_linking(data)?;
                continue;
            }
            let slot = ranges
                .get_mut(section as usize)
                .ok_or_else(|| InterruptError::new(format!("unsupported section {section}")))?;
            *slot = Some(start..start + length);
        }
        Ok(Input { bytes, ranges })
    }

    fn range(&self, section: u8) -> Option<Range<usize>> {
        self.ranges[section as usize].clone()
    }

    /// The section's length in bytes, or 0 when it is absent.
    fn length(&self, section: u8) -> usize {
        self.range(section).map_or(0, |range| range.len())
    }

    /// A reader over the section's contents, at its absolute position; an absent section reads
    /// as an empty vector.
    fn reader(&self, section: u8) -> BinaryReader<'a> {
        match self.range(section) {
            Some(range) => BinaryReader::new(&self.bytes[range.clone()], range.start as u64),
            None => BinaryReader::new(&[0], 0),
        }
    }

    fn data(&self, section: u8) -> Option<&'a [u8]> {
        self.range(section).map(|range| &self.bytes[range])
    }
}

fn refuse_linking(data: &[u8]) -> Result<(), InterruptError> {
    let name = BinaryReader::new(data, 0).read_string()?;
    let linking = name == LINKING
        || name == DYLINK
        || name.starts_with(DYLINK_PREFIX)
        || name.starts_with(RELOC_PREFIX);
    if linking {
        return Err(InterruptError::new(format!(
            "linker metadata {name} is unsupported"
        )));
    }
    Ok(())
}

/// The output's sections, by id: rewritten, or the input's.
struct Output {
    rewritten: [Option<Vec<u8>>; id::SLOTS],
}

impl Output {
    fn set(&mut self, section: u8, data: Vec<u8>) {
        self.rewritten[section as usize] = Some(data);
    }

    /// The module, in one allocation of its exact size: on a module of hundreds of megabytes a
    /// growing buffer would briefly hold the output almost three times over.
    fn finish(
        self,
        input: &Input<'_>,
        hints: &[FunctionHints],
        rewind_map: Option<&[u8]>,
    ) -> Vec<u8> {
        let mut hint_section = Vec::new();
        if !hints.is_empty() {
            hints::section(hints).append_to(&mut hint_section);
        }
        let mut map_section = Vec::new();
        if let Some(data) = rewind_map {
            CustomSection {
                name: Cow::Borrowed(abi::REWIND_MAP_SECTION),
                data: Cow::Borrowed(data),
            }
            .append_to(&mut map_section);
        }
        let sections: Vec<(u8, &[u8])> = ORDER
            .iter()
            .filter_map(|&section| match &self.rewritten[section as usize] {
                Some(data) => Some((section, data.as_slice())),
                None => input.data(section).map(|data| (section, data)),
            })
            .collect();
        let length = sections.iter().fold(
            HEADER_BYTES + hint_section.len() + map_section.len(),
            |sum, (_, data)| sum + 1 + leb_len(data.len()) + data.len(),
        );
        let mut out = Vec::with_capacity(length);
        out.extend_from_slice(&input.bytes[..HEADER_BYTES]);
        for (section, data) in sections {
            if section == id::CODE {
                out.extend_from_slice(&hint_section);
            }
            out.push(section);
            data.len().encode(&mut out);
            out.extend_from_slice(data);
        }
        out.extend_from_slice(&map_section);
        debug_assert_eq!(out.len(), length);
        out
    }
}

/// The bytes of `value` as an unsigned LEB128.
fn leb_len(value: usize) -> usize {
    (usize::BITS - (value | 1).leading_zeros()).div_ceil(7) as usize
}

/// A vector's count, re-encoded, then the rest of the section `reader` is in.
fn recount(reader: &BinaryReader<'_>, count: u32) -> Result<Vec<u8>, InterruptError> {
    let mut rest = reader.clone();
    let mut out = Vec::new();
    count.encode(&mut out);
    out.extend_from_slice(rest.read_bytes(rest.bytes_remaining())?);
    Ok(out)
}

struct Signature {
    params: Vec<ValType>,
    results: Vec<ValType>,
}

fn value_types(reader: &mut BinaryReader<'_>) -> Result<Vec<ValType>, InterruptError> {
    let count = reader.read_var_u32()?;
    (0..count).map(|_| types::value_type(reader)).collect()
}

fn signatures(input: &Input<'_>) -> Result<Vec<Signature>, InterruptError> {
    let mut reader = input.reader(id::TYPE);
    let count = reader.read_var_u32()?;
    let mut types = Vec::with_capacity(count as usize);
    for _ in 0..count {
        if reader.read_u8()? != FUNC_TYPE {
            return Err(InterruptError::new(
                "unsupported GC recursive/subtype definition",
            ));
        }
        let params = value_types(&mut reader)?;
        let results = value_types(&mut reader)?;
        types.push(Signature { params, results });
    }
    Ok(types)
}

/// The type section with the fatal check's type, the supervised waits', the two of the helpers
/// and, for an imported start function, the wrapper's.
fn type_section(
    input: &Input<'_>,
    profile: Profile,
    helpers: u32,
    start_wrapper: bool,
    notes: Option<&Notes>,
) -> Result<Vec<u8>, InterruptError> {
    let supervised = profile == Profile::Supervised;
    let mut reader = input.reader(id::TYPE);
    let count = reader.read_var_u32()?;
    let extra = profile.added_imports() + helper_types(helpers) + u32::from(start_wrapper);
    let extra = extra + notes.map_or(0, |notes| 1 + notes.count());
    let mut out = recount(&reader, count + extra)?;
    out.extend([FUNC_TYPE, 0, 1, I32]);
    if supervised {
        out.extend([FUNC_TYPE, 4, I32, I32, I64, I32, 1, I32]);
        out.extend([FUNC_TYPE, 4, I32, I64, I64, I32, 1, I32]);
    }
    if notes.is_some() {
        out.extend([FUNC_TYPE, 4, I32, I32, I64, I64, 1, I64]);
    }
    if helpers > 0 {
        out.extend([FUNC_TYPE, 1, I32, 1, I32]);
        out.extend([FUNC_TYPE, 3, I32, I32, I32, 0]);
    }
    if let Some(notes) = notes {
        out.extend_from_slice(&notes.types);
    }
    if start_wrapper {
        out.extend([FUNC_TYPE, 0, 0]);
    }
    Ok(out)
}

/// The types of the helpers: of those that count, and of those that move.
fn helper_types(helpers: u32) -> u32 {
    if helpers == 0 { 0 } else { 2 }
}

/// What the import section declares.
#[derive(Default)]
struct Imports {
    count: u32,
    functions: u32,
    tables: u32,
    memories: u32,
    shared_env_memories: u32,
    initial_pages: u64,
    globals: u32,
}

/// Reads the import section in order, checking each import where the rewriter does: a
/// `runtime_proc` import by name and signature, then a table's or global's type.
fn imports(input: &Input<'_>, types: &[Signature]) -> Result<Imports, InterruptError> {
    let mut reader = input.reader(id::IMPORT);
    let mut summary = Imports {
        count: reader.read_var_u32()?,
        ..Imports::default()
    };
    for _ in 0..summary.count {
        let module = reader.read_string()?;
        let name = reader.read_string()?;
        let ty = import_type(&mut reader, module == HOST_MODULE)?;
        if module == HOST_MODULE {
            host_import(name, ty, types)?;
        }
        match ty {
            TypeRef::Func(_) | TypeRef::FuncExact(_) => summary.functions += 1,
            TypeRef::Memory(memory) => {
                summary.memories += 1;
                summary.initial_pages = memory.initial;
                summary.shared_env_memories += u32::from(shared_env(module, name, memory));
            }
            TypeRef::Global(_) => summary.globals += 1,
            TypeRef::Table(_) => summary.tables += 1,
            TypeRef::Tag(_) => {}
        }
    }
    Ok(summary)
}

/// An import's kind and type; a table's or global's type is checked first, except on a
/// `runtime_proc` import, which must be a function.
fn import_type(reader: &mut BinaryReader<'_>, host: bool) -> Result<TypeRef, InterruptError> {
    let mut ty = reader.clone();
    let kind = ty.read_u8()?;
    match kind {
        _ if host => {}
        KIND_TABLE => types::reference_type(&ty)?,
        KIND_GLOBAL => {
            types::value_type(&mut ty)?;
        }
        _ => {}
    }
    Ok(reader.read()?)
}

fn shared_env(module: &str, name: &str, memory: MemoryType) -> bool {
    let limits = memory.shared && memory.maximum.is_some() && !memory.memory64;
    module == ENV_MODULE && name == MEMORY_IMPORT && limits
}

/// Each table's reference type, returning the number of defined tables.
fn tables(input: &Input<'_>) -> Result<u32, InterruptError> {
    let mut reader = input.reader(id::TABLE);
    let count = reader.read_var_u32()?;
    for _ in 0..count {
        types::reference_type(&reader)?;
        reader.read::<wasmparser::Table<'_>>()?;
    }
    Ok(count)
}

/// Appends the identity-mapped `__wafflify_funcs` table (`funcref`, `min = max = total_functions`).
fn append_funcs_table(input: &Input<'_>, total_functions: u32) -> Result<Vec<u8>, InterruptError> {
    let mut reader = input.reader(id::TABLE);
    let count = reader.read_var_u32()?;
    let mut out = recount(&reader, count + 1)?;
    out.push(FUNCREF);
    out.push(LIMITS_HAS_MAX);
    total_functions.encode(&mut out);
    total_functions.encode(&mut out);
    Ok(out)
}

/// What a module's final rewind map adds to it.
pub(crate) struct MapParts {
    exports: Vec<(String, u32)>,
    /// The functions `__wafflify_funcs` holds.
    runs: Vec<Range<u32>>,
    encoded: Vec<u8>,
}

/// Finalizes the rewind map once the module's indices are known, with the function that shifts
/// them. A companion has no map, so the build that only synthesizes companions links none of
/// the code behind this.
pub(crate) type FinalizeMap<'d> = dyn Fn(FinalizeParams, &dyn Fn(u32) -> u32) -> MapParts + 'd;

pub(crate) fn finalize_map(
    draft: &RewindMapDraft,
    params: FinalizeParams,
    shift: &dyn Fn(u32) -> u32,
) -> MapParts {
    let total_functions = params.total_functions;
    let exports = table_exports(draft, params.funcs_table_idx);
    let map = draft.finalize(params, shift);
    MapParts {
        exports,
        runs: non_hole_runs(total_functions, &map.func_holes()),
        encoded: map.encode(),
    }
}

/// Generated table exports appended together after pre-instrumentation verification.
fn table_exports(draft: &RewindMapDraft, funcs_table_idx: u32) -> Vec<(String, u32)> {
    let mut exports = Vec::with_capacity(2 + draft.guest_tables.len());
    exports.push((
        String::from(abi::COPIES_TABLE_EXPORT),
        draft.copies_table_idx,
    ));
    exports.push((String::from(abi::FUNCS_TABLE_EXPORT), funcs_table_idx));
    for guest in &draft.guest_tables {
        exports.push((
            format!("{}{}", abi::GUEST_TABLE_EXPORT_PREFIX, guest.table_idx),
            guest.table_idx,
        ));
    }
    exports
}

/// Encodes one active `funcref` element segment populating `table[run.start..run.end]` with
/// identity function indices `run.start..run.end`.
fn encode_identity_element_run(out: &mut Vec<u8>, table: u32, run: Range<u32>) {
    ELEMENT_TABLE.encode(out);
    table.encode(out);
    out.push(op::I32_CONST);
    (run.start as i32).encode(out);
    out.push(op::END);
    out.push(ELEMENT_KIND_FUNCREF);
    (run.end - run.start).encode(out);
    for fidx in run {
        fidx.encode(out);
    }
}

/// A `runtime_proc` import must be a function the host provides, with its exact signature.
fn host_import(name: &str, ty: TypeRef, types: &[Signature]) -> Result<(), InterruptError> {
    let TypeRef::Func(index) = ty else {
        return Err(InterruptError::new(format!(
            "{HOST_MODULE}.{name} must be a function import"
        )));
    };
    let expected = signatures::runtime_proc(name)
        .filter(|_| name != FATAL_IMPORT)
        .ok_or_else(|| InterruptError::new(format!("unsupported {HOST_MODULE} import {name}")))?;
    let matches = types.get(index as usize).is_some_and(|actual| {
        actual.params == expected.params && actual.results == expected.results
    });
    if !matches {
        return Err(InterruptError::new(format!(
            "invalid {HOST_MODULE}.{name} signature"
        )));
    }
    Ok(())
}

fn import_section(
    input: &Input<'_>,
    imports: &Imports,
    types: u32,
    profile: Profile,
    notes: bool,
) -> Result<Vec<u8>, InterruptError> {
    let mut reader = input.reader(id::IMPORT);
    reader.read_var_u32()?;
    let added = profile.added_imports() + u32::from(notes);
    let mut out = recount(&reader, imports.count + added)?;
    let mut append = |name: &str, ty: u32| {
        HOST_MODULE.encode(&mut out);
        name.encode(&mut out);
        out.push(KIND_FUNCTION);
        ty.encode(&mut out);
    };
    append(FATAL_IMPORT, types);
    if profile == Profile::Supervised {
        append(WAIT32_IMPORT, types + 1);
        append(WAIT64_IMPORT, types + 2);
    }
    if notes {
        append(notes::IMPORT, types + profile.added_imports());
    }
    Ok(out)
}

/// The function section with the helpers' types before the defined functions and the wrappers'
/// after them, and the number of defined functions.
fn function_section(
    input: &Input<'_>,
    output: &mut Output,
    before: &[u32],
    after: &[u32],
) -> Result<u32, InterruptError> {
    let mut reader = input.reader(id::FUNCTION);
    let count = reader.read_var_u32()?;
    if before.is_empty() && after.is_empty() {
        return Ok(count);
    }
    let mut out = Vec::new();
    (count + (before.len() + after.len()) as u32).encode(&mut out);
    for ty in before {
        ty.encode(&mut out);
    }
    out.extend_from_slice(reader.read_bytes(reader.bytes_remaining())?);
    for ty in after {
        ty.encode(&mut out);
    }
    output.set(id::FUNCTION, out);
    Ok(count)
}

fn memories(input: &Input<'_>, imports: &Imports, supervised: bool) -> Result<(), InterruptError> {
    let defined = input.reader(id::MEMORY).read_var_u32()?;
    if imports.memories + defined > 1 {
        return Err(InterruptError::new("multi-memory is unsupported"));
    }
    if supervised && (imports.shared_env_memories != 1 || defined != 0) {
        return Err(InterruptError::new(
            "supervised threads require one imported shared env.memory with a maximum",
        ));
    }
    Ok(())
}

/// The global section with the countdown appended, and its number of defined globals.
fn global_section(
    input: &Input<'_>,
    context: &Context,
    interval: u32,
    stats: &mut InterruptStats,
) -> Result<Vec<u8>, InterruptError> {
    let mut reader = input.reader(id::GLOBAL);
    let count = reader.read_var_u32()?;
    let mut out = Vec::new();
    let extra = context.notes.as_ref().map_or(0, |_| notes::GLOBALS);
    (count + 1 + extra).encode(&mut out);
    for _ in 0..count {
        let start = reader.original_position() as usize;
        types::value_type(&mut reader.clone())?;
        reader.read::<wasmparser::GlobalType>()?;
        let end = reader.original_position() as usize;
        out.extend_from_slice(&input.bytes[start..end]);
        code::expression(input.bytes, &mut reader, &mut out, context, stats)?;
    }
    if let Some(notes) = &context.notes {
        notes.globals(&mut out);
    }
    out.extend([I32, MUTABLE, op::I32_CONST]);
    (interval as i32).encode(&mut out);
    out.push(op::END);
    Ok(out)
}

fn export_section(
    input: &Input<'_>,
    context: &Context,
    extra_tables: &[(String, u32)],
) -> Result<Option<Vec<u8>>, InterruptError> {
    if input.range(id::EXPORT).is_none() && extra_tables.is_empty() && context.notes.is_none() {
        return Ok(None);
    }
    let mut reader = input.reader(id::EXPORT);
    let count = reader.read_var_u32()?;
    let mut out = Vec::new();
    let extra = context.notes.as_ref().map_or(0, |_| notes::GLOBALS);
    (count + extra_tables.len() as u32 + extra).encode(&mut out);
    for _ in 0..count {
        let start = reader.original_position() as usize;
        reader.skip_string()?;
        let kind = reader.read_u8()?;
        if kind > KIND_TAG {
            return Err(InterruptError::new("unsupported export kind"));
        }
        let end = reader.original_position() as usize;
        out.extend_from_slice(&input.bytes[start..end]);
        let index = reader.read_var_u32()?;
        let index = match kind {
            KIND_FUNCTION => context.shifted(index),
            _ => index,
        };
        index.encode(&mut out);
    }
    if let Some(notes) = &context.notes {
        notes.exports(&mut out);
    }
    for (name, table_idx) in extra_tables {
        name.as_str().encode(&mut out);
        out.push(KIND_TABLE);
        table_idx.encode(&mut out);
    }
    Ok(Some(out))
}

fn element_section(
    input: &Input<'_>,
    context: &Context,
    stats: &mut InterruptStats,
    funcs_runs: Option<(u32, &[Range<u32>])>,
) -> Result<Option<Vec<u8>>, InterruptError> {
    let extra = funcs_runs.map_or(0, |(_, runs)| runs.len() as u32);
    if input.range(id::ELEMENT).is_none() && extra == 0 {
        return Ok(None);
    }
    let mut reader = input.reader(id::ELEMENT);
    let count = reader.read_var_u32()?;
    // Shifted function indices grow only where a shift crosses a LEB128 boundary.
    let mut out = Vec::with_capacity(input.length(id::ELEMENT));
    (count + extra).encode(&mut out);
    for _ in 0..count {
        element_segment(input.bytes, &mut reader, &mut out, context, stats)?;
    }
    if let Some((table, runs)) = funcs_runs {
        for run in runs {
            encode_identity_element_run(&mut out, table, run.clone());
        }
    }
    Ok(Some(out))
}

fn element_segment(
    bytes: &[u8],
    reader: &mut BinaryReader<'_>,
    out: &mut Vec<u8>,
    context: &Context,
    stats: &mut InterruptStats,
) -> Result<(), InterruptError> {
    let flags = reader.read_var_u32()?;
    if flags > ELEMENT_FLAGS_LAST {
        return Err(InterruptError::new("unsupported element segment flags"));
    }
    flags.encode(out);
    let active = flags & ELEMENT_PASSIVE == 0;
    let expressions = flags & ELEMENT_EXPRESSIONS != 0;
    if active && flags & ELEMENT_TABLE != 0 {
        reader.read_var_u32()?.encode(out);
    }
    if active {
        code::expression(bytes, reader, out, context, stats)?;
    }
    let explicit_kind = flags & (ELEMENT_PASSIVE | ELEMENT_TABLE) != 0;
    if explicit_kind && !expressions {
        if reader.read_u8()? != ELEMENT_KIND_FUNCREF {
            return Err(InterruptError::new("unsupported element kind"));
        }
        out.push(ELEMENT_KIND_FUNCREF);
    }
    if explicit_kind && expressions {
        let start = reader.original_position() as usize;
        types::reference_type(reader)?;
        reader.read::<RefType>()?;
        out.extend_from_slice(&bytes[start..reader.original_position() as usize]);
    }
    let items = reader.read_var_u32()?;
    items.encode(out);
    for _ in 0..items {
        if expressions {
            code::expression(bytes, reader, out, context, stats)?;
            continue;
        }
        context.shifted(reader.read_var_u32()?).encode(out);
    }
    Ok(())
}

fn data_section(
    input: &Input<'_>,
    context: &Context,
    stats: &mut InterruptStats,
) -> Result<Option<Vec<u8>>, InterruptError> {
    if input.range(id::DATA).is_none() {
        return Ok(None);
    }
    let mut reader = input.reader(id::DATA);
    let count = reader.read_var_u32()?;
    // Segments and their offsets are copied unchanged, so the section is at most the input's.
    let mut out = Vec::with_capacity(input.length(id::DATA));
    count.encode(&mut out);
    for _ in 0..count {
        let flags = reader.read_var_u32()?;
        if flags > DATA_ACTIVE_MEMORY {
            return Err(InterruptError::new("unsupported data segment flags"));
        }
        flags.encode(&mut out);
        if flags == DATA_ACTIVE_MEMORY {
            if reader.read_var_u32()? != 0 {
                return Err(InterruptError::new("multi-memory is unsupported"));
            }
            0u32.encode(&mut out);
        }
        if flags != DATA_PASSIVE {
            code::expression(input.bytes, &mut reader, &mut out, context, stats)?;
        }
        let length = reader.read_var_u32()?;
        length.encode(&mut out);
        out.extend_from_slice(reader.read_bytes(length as usize)?);
    }
    Ok(Some(out))
}

fn start_function(input: &Input<'_>) -> Result<Option<u32>, InterruptError> {
    if input.range(id::START).is_none() {
        return Ok(None);
    }
    Ok(Some(input.reader(id::START).read_var_u32()?))
}

/// `local.get 0..3; call $host; local.tee 4; i32.const 0; i32.lt_s; if; unreachable; end;
/// local.get 4`: a negative host result traps.
fn wait_wrapper(host: u32) -> Vec<u8> {
    let mut body = alloc::vec![1, 1, I32];
    for index in 0..WAIT_PARAMETERS {
        body.push(op::LOCAL_GET);
        index.encode(&mut body);
    }
    body.push(op::CALL);
    host.encode(&mut body);
    body.extend([op::LOCAL_TEE, WAIT_PARAMETERS as u8, op::I32_CONST, 0]);
    body.extend([op::I32_LT_S, op::IF, op::VOID, op::UNREACHABLE, op::END]);
    body.extend([op::LOCAL_GET, WAIT_PARAMETERS as u8, op::END]);
    body
}

/// The imported start function's wrapper: the host check, then the call.
fn start_wrapper(fatal: u32, target: u32) -> Vec<u8> {
    let mut body = alloc::vec![0];
    body.extend(code::host_check(fatal));
    body.push(op::CALL);
    target.encode(&mut body);
    body.push(op::END);
    body
}

struct CodeInput<'c> {
    function_count: u32,
    /// The bodies that come before the module's own.
    helpers: &'c [Vec<u8>],
    /// Which defined functions check in at their entry.
    entries: Entries,
    defined_start: Option<u32>,
    imported_start: Option<u32>,
    policy: Policy,
    hints: &'c [FunctionHints],
}

fn push_body(out: &mut Vec<u8>, body: &[u8]) {
    body.len().encode(out);
    out.extend_from_slice(body);
}

/// Instrumentation grew the code of measured real programs by 5% to 13%. A quarter of headroom
/// keeps a code section of hundreds of megabytes from doubling its buffer while it is written.
const CODE_GROWTH_HEADROOM: usize = 4;

/// The rewritten code section, and the hints moved with their functions.
struct Code {
    section: Vec<u8>,
    hints: Vec<FunctionHints>,
}

fn code_section(
    input: &Input<'_>,
    context: &Context,
    code_input: &CodeInput<'_>,
    stats: &mut InterruptStats,
) -> Result<Option<Code>, InterruptError> {
    let supervised = context.waits.is_some();
    let wrappers = u32::from(supervised) * 2 + u32::from(code_input.imported_start.is_some());
    let added = wrappers + code_input.helpers.len() as u32;
    if input.range(id::CODE).is_none() && added == 0 {
        return match code_input.hints.first() {
            Some(hint) => Err(bodiless(hint)),
            None => Ok(None),
        };
    }
    let mut reader = input.reader(id::CODE);
    let bodies = reader.read_var_u32()?;
    if bodies != code_input.function_count {
        return Err(InterruptError::new("function/code count mismatch"));
    }
    let fatal = context.imported_functions;
    let entry = match code_input.policy {
        Policy::Entry => code::host_check(fatal),
        Policy::Circles | Policy::Countdown => context.checkpoint.clone(),
    };
    let start_gate = code::host_check(fatal);
    let mut pending = code_input.hints;
    let mut moved = Vec::new();
    let length = input.length(id::CODE);
    let mut out = Vec::with_capacity(length + length / CODE_GROWTH_HEADROOM);
    (bodies + added).encode(&mut out);
    for helper in code_input.helpers {
        push_body(&mut out, helper);
    }
    let mut body = Vec::new();
    for index in 0..bodies {
        let size = reader.read_var_u32()? as usize;
        let start = reader.original_position();
        let data = reader.read_bytes(size)?;
        let function = FunctionBody::new(BinaryReader::new(data, start));
        let input_index = context.imported_functions + index;
        let hints = take_hints(&mut pending, input_index);
        let prologue = Prologue {
            start_gate: (code_input.defined_start == Some(index)).then_some(start_gate.as_slice()),
            entry: code_input.entries.has(index).then_some(entry.as_slice()),
        };
        stats.entries += u32::from(prologue.entry.is_some());
        body.clear();
        let function_hints = code::body(
            input.bytes,
            &function,
            &mut body,
            context,
            prologue,
            hints,
            stats,
        )?;
        push_body(&mut out, &body);
        stats.functions += 1;
        if hints.is_some() {
            moved.push(FunctionHints {
                function: context.shifted(input_index),
                hints: function_hints,
            });
        }
    }
    if let Some(hint) = pending.first() {
        return Err(bodiless(hint));
    }
    if supervised {
        // The host waits follow the fatal check's import.
        push_body(&mut out, &wait_wrapper(fatal + 1));
        push_body(&mut out, &wait_wrapper(fatal + 2));
    }
    if let Some(target) = code_input.imported_start {
        push_body(&mut out, &start_wrapper(fatal, target));
    }
    Ok(Some(Code {
        section: out,
        hints: moved,
    }))
}

fn bodiless(hint: &FunctionHints) -> InterruptError {
    InterruptError::new(format!(
        "branch hints for function {}, which has no body",
        hint.function
    ))
}

/// Which defined functions check in at their entry.
pub(super) enum Entries {
    All,
    /// By their place among the defined functions.
    Some(Vec<bool>),
}

impl Entries {
    fn has(&self, function: u32) -> bool {
        match self {
            Entries::All => true,
            Entries::Some(checks) => checks[function as usize],
        }
    }
}

/// Chooses the entries of a module, given its bytes.
pub(super) type Choose = fn(&[u8]) -> Result<Entries, InterruptError>;

/// The hints for `function`, if the next ones are for it. Hints must come in function order.
fn take_hints<'h>(pending: &mut &'h [FunctionHints], function: u32) -> Option<&'h FunctionHints> {
    let (first, rest) = pending.split_first()?;
    if first.function != function {
        return None;
    }
    *pending = rest;
    Some(first)
}

/// Rewrites the module, and returns it with what the pass did. Without `choose` every function
/// checks in at its entry and nothing counts what an instruction moves, which is what a companion
/// needs: the copies of functions call the program's own helpers.
pub(super) fn rewrite(
    bytes: &[u8],
    options: &InterruptOptions,
    hints: &[FunctionHints],
    finalize: Option<&FinalizeMap<'_>>,
    choose: Option<Choose>,
) -> Result<(Vec<u8>, InterruptStats, FunctionMap), InterruptError> {
    let supervised = options.profile == Profile::Supervised;
    let added_imports = options.profile.added_imports() + u32::from(options.store_notes.is_some());
    let input = Input::read(bytes)?;
    let mut output = Output {
        rewritten: Default::default(),
    };
    let mut stats = InterruptStats::default();
    let start = start_function(&input)?;
    let types = signatures(&input)?;
    let type_count = types.len() as u32;
    let imports = imports(&input, &types)?;
    let imported_start = start.filter(|index| *index < imports.functions);
    let defined_start = start
        .filter(|index| *index >= imports.functions)
        .map(|index| index - imports.functions);
    let defined_memories = input.reader(id::MEMORY).read_var_u32()?;
    let helpers = match choose {
        Some(_) => bulk::helpers(imports.memories + defined_memories > 0),
        None => 0,
    };
    memories(&input, &imports, supervised)?;
    let global = imports.globals + input.reader(id::GLOBAL).read_var_u32()?;
    let first = imports.functions + added_imports;
    let mut notes = options
        .store_notes
        .map(|address| {
            Notes::new(
                bytes,
                address,
                options.profile,
                imports.initial_pages,
                first + helpers,
                global,
            )
        })
        .transpose()?;
    let noted = notes.as_ref().map_or(0, Notes::count);
    let waits_at = first + helpers + noted + input.reader(id::FUNCTION).read_var_u32()?;
    if let Some(notes) = &mut notes {
        notes.add_atomics(first - 1, [waits_at, waits_at + 1]);
    }
    let types_out = type_section(
        &input,
        options.profile,
        helpers,
        imported_start.is_some(),
        notes.as_ref(),
    )?;
    output.set(id::TYPE, types_out);
    let imports_out = import_section(
        &input,
        &imports,
        type_count,
        options.profile,
        notes.is_some(),
    )?;
    output.set(id::IMPORT, imports_out);
    // The added types follow the input's, one per added import, then the helpers', then the start
    // wrapper's.
    let helper_type = type_count + added_imports;
    let first_note_type = helper_type + helper_types(helpers);
    let helper_functions: Vec<u32> = bulk::counts(helpers)
        .map(|counts| helper_type + u32::from(!counts))
        .chain(first_note_type..first_note_type + noted)
        .collect();
    let mut wrapper_types = Vec::new();
    if supervised {
        wrapper_types.extend([type_count + 1, type_count + 2]);
    }
    if imported_start.is_some() {
        wrapper_types.push(first_note_type + noted);
    }
    let function_count = function_section(&input, &mut output, &helper_functions, &wrapper_types)?;
    let defined_tables = tables(&input)?;

    // The helpers come before the defined functions. The wrappers follow them: the waits', then
    // the start function's.
    let added_functions = added_imports + helpers + noted;
    let first_added = imports.functions + added_functions + function_count;
    let waits = supervised.then_some([first_added, first_added + 1]);
    let start_wrapper = imported_start.map(|_| first_added + 2 * u32::from(supervised));
    let total_functions = first_added + wrapper_types.len() as u32;
    let countdown_global = global + notes.as_ref().map_or(0, |_| notes::GLOBALS);
    let fatal_fidx = imports.functions;
    let mut context = Context {
        notes,
        imported_functions: imports.functions,
        added_functions,
        helpers: (helpers > 0).then_some(Helpers {
            first: imports.functions + added_imports,
            moves_type: helper_type + 1,
        }),
        waits,
        checkpoint: code::checkpoint(countdown_global, fatal_fidx, options.interval),
    };
    let globals = global_section(&input, &context, options.interval, &mut stats)?;
    output.set(id::GLOBAL, globals);

    let funcs_table_idx = imports.tables + defined_tables;
    let map = match finalize {
        Some(finalize) => {
            output.set(id::TABLE, append_funcs_table(&input, total_functions)?);
            Some(finalize(
                FinalizeParams {
                    profile: match options.profile {
                        Profile::Ordinary => MapProfile::Ordinary,
                        Profile::Supervised => MapProfile::Supervised,
                    },
                    policy: MapPolicy::from_interrupt(options.policy),
                    interval: options.interval,
                    total_functions,
                    imported_functions: imports.functions + added_imports,
                    fatal_fidx: Some(fatal_fidx),
                    raw_wait_fidxs: supervised.then_some([fatal_fidx + 1, fatal_fidx + 2]),
                    start_fidx: start.map(|s| context.shifted(s)),
                    start_wrapper_fidx: start_wrapper,
                    countdown_global: Some(countdown_global),
                    wait_wrappers: waits,
                    funcs_table_idx,
                },
                &|fidx| context.shifted(fidx),
            ))
        }
        None => None,
    };
    let map = map.as_ref();

    let extra_exports = map.map_or(&[][..], |map| map.exports.as_slice());
    if let Some(exports) = export_section(&input, &context, extra_exports)? {
        output.set(id::EXPORT, exports);
    }
    if let Some(start) = start {
        let mut out = Vec::new();
        start_wrapper
            .unwrap_or_else(|| context.shifted(start))
            .encode(&mut out);
        output.set(id::START, out);
    }
    let funcs_runs = map.map(|map| (funcs_table_idx, map.runs.as_slice()));
    if let Some(elements) = element_section(&input, &context, &mut stats, funcs_runs)? {
        output.set(id::ELEMENT, elements);
    }
    let entries = match (choose, options.policy) {
        (Some(choose), Policy::Circles) => choose(bytes)?,
        _ => Entries::All,
    };
    let places = Places {
        note_range: context.notes.as_ref().map(|notes| notes.range),
        first: imports.functions + added_imports,
        countdown: countdown_global,
        fatal: fatal_fidx,
        interval: options.interval,
    };
    let mut helper_bodies = match helpers {
        0 => Vec::new(),
        _ => places.bodies(&context.checkpoint, helpers),
    };
    if let Some(notes) = &mut context.notes {
        helper_bodies.append(&mut notes.bodies);
    }
    stats.helpers = helpers + noted;
    let code_input = CodeInput {
        function_count,
        helpers: &helper_bodies,
        entries,
        defined_start,
        imported_start,
        policy: options.policy,
        hints,
    };
    let mut moved = Vec::new();
    if let Some(code) = code_section(&input, &context, &code_input, &mut stats)? {
        output.set(id::CODE, code.section);
        moved = code.hints;
    }
    if let Some(data) = data_section(&input, &context, &mut stats)? {
        output.set(id::DATA, data);
    }
    stats.branch_hints = hints::count(&moved);
    let functions = FunctionMap::shifted(imports.functions, function_count, added_functions);
    Ok((
        output.finish(&input, &moved, map.map(|map| map.encoded.as_slice())),
        stats,
        functions,
    ))
}

/// Finalizes a standalone `wafflify::transform()` module without interrupt instrumentation:
/// appends `__wafflify_funcs`, its active identity element runs, all generated table exports,
/// and the `wafflify.rewind_map` custom section (carrying [`MapProfile::Uninstrumented`]),
/// preserving existing custom sections (such as `name` and `metadata.code.branch_hint`).
pub(crate) fn finalize_uninstrumented(
    bytes: &[u8],
    draft: &RewindMapDraft,
    hints: &[FunctionHints],
) -> Result<Vec<u8>, InterruptError> {
    let input = Input::read(bytes)?;
    let mut output = Output {
        rewritten: Default::default(),
    };
    let defined_tables = tables(&input)?;
    // Count imported tables directly (admitted inputs have 0, keep exact).
    let mut imported_tables = 0u32;
    {
        let mut reader = input.reader(id::IMPORT);
        let count = reader.read_var_u32()?;
        for _ in 0..count {
            reader.skip_string()?;
            reader.skip_string()?;
            if matches!(reader.read::<TypeRef>()?, TypeRef::Table(_)) {
                imported_tables += 1;
            }
        }
    }
    let funcs_table_idx = imported_tables + defined_tables;
    let total_functions = draft.total_functions;
    output.set(id::TABLE, append_funcs_table(&input, total_functions)?);
    let map = finalize_map(
        draft,
        FinalizeParams {
            profile: MapProfile::Uninstrumented,
            policy: MapPolicy::Countdown,
            interval: 0,
            total_functions,
            imported_functions: draft.imported_functions,
            fatal_fidx: None,
            raw_wait_fidxs: None,
            start_fidx: draft.start_fidx,
            start_wrapper_fidx: None,
            countdown_global: None,
            wait_wrappers: None,
            funcs_table_idx,
        },
        &|fidx| fidx,
    );
    let identity_context = Context {
        notes: None,
        imported_functions: draft.imported_functions,
        added_functions: 0,
        helpers: None,
        waits: None,
        checkpoint: Vec::new(),
    };
    let mut stats = InterruptStats::default();
    if let Some(exports) = export_section(&input, &identity_context, &map.exports)? {
        output.set(id::EXPORT, exports);
    }
    if let Some(elements) = element_section(
        &input,
        &identity_context,
        &mut stats,
        Some((funcs_table_idx, &map.runs)),
    )? {
        output.set(id::ELEMENT, elements);
    }
    let mut out = output.finish(&input, hints, Some(&map.encoded));
    // Re-attach preserved non-hint custom sections (e.g., `name`) from the transform output.
    append_non_hint_custom_sections(bytes, &mut out)?;
    Ok(out)
}

fn append_non_hint_custom_sections(bytes: &[u8], out: &mut Vec<u8>) -> Result<(), InterruptError> {
    let mut reader = BinaryReader::new(bytes, 0);
    reader.read_bytes(HEADER_BYTES)?;
    while !reader.eof() {
        let section = reader.read_u8()?;
        let length = reader.read_var_u32()? as usize;
        let data = reader.read_bytes(length)?;
        if section != id::CUSTOM {
            continue;
        }
        let name = BinaryReader::new(data, 0).read_string()?;
        if name == hints::BRANCH_HINT_SECTION || name == abi::REWIND_MAP_SECTION {
            continue;
        }
        out.push(id::CUSTOM);
        length.encode(out);
        out.extend_from_slice(data);
    }
    Ok(())
}
