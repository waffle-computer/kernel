//! On-demand companion rewind-copy synthesizer (ABI revision 2).
//!
//! Recovers each requested lazy closure function's authoritative capture plan directly from
//! `main.wasm`'s normal body + `wafflify.rewind_map` (never re-running `liveness::solve`), emits
//! its rewind copy (preserving `SPLIT_COPIES_ABOVE` / `OUTLINE_ABOVE`), runs
//! `interrupt::instrument_companion` with `main`'s exact profile/policy/interval, and
//! validates the finished companion in builds that check what they write.

mod tracking;

use crate::abi;
use crate::check;
use crate::emit::{
    self, CompanionEnv, Outlined, Patched, Prologue, Rewind, Thresholds, layout_key, type_rank,
    types_of,
};
use crate::interrupt::{self, Growth, InterruptOptions};
use crate::ir;
use crate::order::sort_by_key;
use crate::reencode::Remap;
use crate::rewind_map::{
    ClosureEntry, ClosureKind, MapPolicy, MapProfile, ModuleBindings, NumericType, RewindMap,
};
use crate::runtime::{self, Levers, PassFunctions, PassGlobals, Shared, TypeTable};
use crate::transform::{OUTLINE_ABOVE, SPLIT_COPIES_ABOVE, over_cutoff};
use alloc::borrow::Cow;
use alloc::collections::BTreeMap;
use alloc::format;
use alloc::string::String;
use alloc::vec;
use alloc::vec::Vec;
use wasm_encoder::reencode::Reencode;
use wasm_encoder::{
    Catch as EncCatch, CodeSection, EntityType, ExportKind, ExportSection, Function,
    FunctionSection, ImportSection, Instruction, MemoryType as EncMemType, Module as EncModule,
    NameMap, NameSection, Section, TableType as EncTableType, TagKind, TagType as EncTagType,
    TypeSection,
};
use wasmparser::types::Types;
use wasmparser::{
    BinaryReader, BlockType, Catch, CompositeInnerType, ExternalKind, FuncToValidate,
    FuncValidatorAllocations, FunctionBody, GlobalType, MemoryType, Name, NameSectionReader,
    Operator, Parser, Payload, TableType, TypeRef, ValType, ValidPayload, Validator,
    ValidatorResources, WasmFeatures,
};

/// Which lazy closure ordinals to synthesize into a companion module.
#[derive(Clone, Copy, Debug)]
pub enum TargetOrdinals<'a> {
    /// Every `Lazy` closure ordinal in `wafflify.rewind_map` (whole-closure companion).
    All,
    /// A specific subset of `Lazy` closure ordinals (sorted and deduplicated internally).
    Subset(&'a [u32]),
    /// Every `Lazy` closure ordinal that is not in this list, which names lazy ones only.
    Except(&'a [u32]),
}

/// Splitting and outlining limits for companion synthesis.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SynthesisOptions {
    pub split_copies_above: u32,
    pub outline_above: u32,
}

impl Default for SynthesisOptions {
    fn default() -> Self {
        SynthesisOptions {
            split_copies_above: SPLIT_COPIES_ABOVE,
            outline_above: OUTLINE_ABOVE,
        }
    }
}

/// Output of [`synthesize_companion`].
pub struct SynthesizedCompanion {
    pub bytes: Vec<u8>,
    /// Sorted, deduplicated lazy ordinals exported as `c<ordinal>`.
    pub ordinals: Vec<u32>,
    pub largest_body_bytes: usize,
    pub cutoff_breaches: u32,
    pub split_copies: u32,
    pub outlined_functions: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LazyError {
    pub message: String,
}

impl LazyError {
    fn new(message: impl Into<String>) -> Self {
        LazyError {
            message: message.into(),
        }
    }
}

impl core::fmt::Display for LazyError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        write!(f, "companion synthesis failed: {}", self.message)
    }
}

impl From<crate::rewind_map::RewindMapError> for LazyError {
    fn from(error: crate::rewind_map::RewindMapError) -> Self {
        LazyError::new(format!("{error}"))
    }
}

impl From<wasmparser::BinaryReaderError> for LazyError {
    fn from(error: wasmparser::BinaryReaderError) -> Self {
        LazyError::new(format!(
            "{} at offset {:#x}",
            error.message(),
            error.offset()
        ))
    }
}

impl From<runtime::RuntimeError> for LazyError {
    fn from(error: runtime::RuntimeError) -> Self {
        LazyError::new(format!("runtime error: {error:?}"))
    }
}

struct CompanionHeader {
    types: TypeTable,
    imports: ImportSection,
    imported_funcs: u32,
    copies_table: u32,
    funcs_table: u32,
    guest_tables: BTreeMap<u32, u32>,
    global_get: BTreeMap<u32, (u32, u32)>,
    global_set: BTreeMap<u32, (u32, u32)>,
    v128_helpers: Vec<(u32, Vec<u8>)>,
    v128_helper_names: Vec<(u32, &'static str)>,
    copies_base: u32,
}

type FuncSig = (Vec<ValType>, Vec<ValType>);

struct ImportedAccessors {
    imported_funcs: u32,
    v128_get: Option<(u32, u32)>,
    v128_set: Option<u32>,
}

fn import_companion_accessors(
    map: &RewindMap,
    comp_types: &mut TypeTable,
    imports: &mut ImportSection,
    global_get: &mut BTreeMap<u32, (u32, u32)>,
    global_set: &mut BTreeMap<u32, (u32, u32)>,
) -> Result<ImportedAccessors, LazyError> {
    let mut imported_funcs = 0u32;
    let mut v128_get_imports: Option<(u32, u32)> = None;
    let mut v128_set_import: Option<u32> = None;
    for kind in NumericType::ALL {
        let group = &map.accessors[kind as usize];
        if !group.get_globals.is_empty() {
            if kind == NumericType::V128 {
                let ty = comp_types.index(&[ValType::I32], &[ValType::I64])?;
                imports.import(
                    abi::COMPANION_MAIN_MODULE,
                    abi::GET_V128_LO_EXPORT,
                    EntityType::Function(ty),
                );
                imports.import(
                    abi::COMPANION_MAIN_MODULE,
                    abi::GET_V128_HI_EXPORT,
                    EntityType::Function(ty),
                );
                v128_get_imports = Some((imported_funcs, imported_funcs + 1));
                imported_funcs += 2;
            } else {
                let ty = comp_types.index(&[ValType::I32], &[kind.val_type()])?;
                let fidx = imported_funcs;
                imports.import(
                    abi::COMPANION_MAIN_MODULE,
                    kind.get_export_name(),
                    EntityType::Function(ty),
                );
                imported_funcs += 1;
                for (slot, &global) in group.get_globals.iter().enumerate() {
                    global_get.insert(global, (slot as u32, fidx));
                }
            }
        }
        if !group.set_globals.is_empty() {
            if kind == NumericType::V128 {
                let ty = comp_types.index(&[ValType::I32, ValType::I64, ValType::I64], &[])?;
                imports.import(
                    abi::COMPANION_MAIN_MODULE,
                    abi::SET_V128_EXPORT,
                    EntityType::Function(ty),
                );
                v128_set_import = Some(imported_funcs);
                imported_funcs += 1;
            } else {
                let ty = comp_types.index(&[kind.val_type(), ValType::I32], &[])?;
                let fidx = imported_funcs;
                imports.import(
                    abi::COMPANION_MAIN_MODULE,
                    kind.set_export_name(),
                    EntityType::Function(ty),
                );
                imported_funcs += 1;
                for (slot, &global) in group.set_globals.iter().enumerate() {
                    global_set.insert(global, (slot as u32, fidx));
                }
            }
        }
    }
    Ok(ImportedAccessors {
        imported_funcs,
        v128_get: v128_get_imports,
        v128_set: v128_set_import,
    })
}

fn build_companion_header(
    map: &RewindMap,
    scanned: &ScannedMain<'_>,
) -> Result<CompanionHeader, LazyError> {
    let mut comp_types = TypeTable::empty(0);
    let mut imports = ImportSection::new();
    let mut global_get: BTreeMap<u32, (u32, u32)> = BTreeMap::new();
    let mut global_set: BTreeMap<u32, (u32, u32)> = BTreeMap::new();

    imports.import(
        "env",
        "memory",
        EntityType::Memory(EncMemType {
            minimum: scanned.memory.initial,
            maximum: scanned.memory.maximum,
            memory64: false,
            shared: scanned.memory.shared,
            page_size_log2: scanned.memory.page_size_log2,
        }),
    );

    let copies_table = 0u32;
    let funcs_table = 1u32;
    let closure_count = map.closures.len() as u64;
    imports.import(
        abi::COMPANION_MAIN_MODULE,
        abi::COPIES_TABLE_EXPORT,
        EntityType::Table(EncTableType {
            element_type: wasm_encoder::RefType::FUNCREF,
            table64: false,
            minimum: closure_count,
            maximum: Some(closure_count),
            shared: false,
        }),
    );
    let total_funcs = u64::from(map.total_functions);
    imports.import(
        abi::COMPANION_MAIN_MODULE,
        abi::FUNCS_TABLE_EXPORT,
        EntityType::Table(EncTableType {
            element_type: wasm_encoder::RefType::FUNCREF,
            table64: false,
            minimum: total_funcs,
            maximum: Some(total_funcs),
            shared: false,
        }),
    );
    let mut guest_tables = BTreeMap::new();
    for (slot, guest) in map.guest_tables.iter().enumerate() {
        let comp_table_idx = 2 + slot as u32;
        let name = format!("{}{}", abi::GUEST_TABLE_EXPORT_PREFIX, guest.table_idx);
        imports.import(
            abi::COMPANION_MAIN_MODULE,
            &name,
            EntityType::Table(EncTableType {
                element_type: wasm_encoder::RefType::FUNCREF,
                table64: false,
                minimum: u64::from(guest.minimum),
                maximum: guest.maximum.map(u64::from),
                shared: false,
            }),
        );
        guest_tables.insert(guest.table_idx, comp_table_idx);
    }
    for (tag_idx, (params, results)) in scanned.tag_sigs.iter().enumerate() {
        let ty = comp_types.index(params, results)?;
        let name = format!("{}{tag_idx}", abi::TAG_EXPORT_PREFIX);
        imports.import(
            abi::COMPANION_MAIN_MODULE,
            &name,
            EntityType::Tag(EncTagType {
                kind: TagKind::Exception,
                func_type_idx: ty,
            }),
        );
    }

    let ImportedAccessors {
        imported_funcs,
        v128_get: v128_get_imports,
        v128_set: v128_set_import,
    } = import_companion_accessors(
        map,
        &mut comp_types,
        &mut imports,
        &mut global_get,
        &mut global_set,
    )?;

    let mut v128_helpers: Vec<(u32, Vec<u8>)> = Vec::new();
    let mut v128_helper_names: Vec<(u32, &'static str)> = Vec::new();
    let mut next_defined = imported_funcs;
    if let Some((lo, hi)) = v128_get_imports {
        let ty = comp_types.index(&[ValType::I32], &[ValType::V128])?;
        let fidx = next_defined;
        next_defined += 1;
        v128_helpers.push((ty, runtime::companion_v128_get(lo, hi).into_raw_body()));
        v128_helper_names.push((fidx, "__wafflify_companion_v128_get"));
        for (slot, &global) in map.accessors[NumericType::V128 as usize]
            .get_globals
            .iter()
            .enumerate()
        {
            global_get.insert(global, (slot as u32, fidx));
        }
    }
    if let Some(set_v128) = v128_set_import {
        let ty = comp_types.index(&[ValType::V128, ValType::I32], &[])?;
        let fidx = next_defined;
        next_defined += 1;
        v128_helpers.push((ty, runtime::companion_v128_set(set_v128).into_raw_body()));
        v128_helper_names.push((fidx, "__wafflify_companion_v128_set"));
        for (slot, &global) in map.accessors[NumericType::V128 as usize]
            .set_globals
            .iter()
            .enumerate()
        {
            global_set.insert(global, (slot as u32, fidx));
        }
    }
    Ok(CompanionHeader {
        types: comp_types,
        imports,
        imported_funcs,
        copies_table,
        funcs_table,
        guest_tables,
        global_get,
        global_set,
        v128_helpers,
        v128_helper_names,
        copies_base: next_defined,
    })
}

/// Synthesizes an interrupt-instrumented (or uninstrumented, matching `main`) companion module
/// exporting `c<ordinal>` for every requested lazy closure ordinal.
pub fn synthesize_companion(
    main_bytes: &[u8],
    targets: TargetOrdinals<'_>,
    options: &SynthesisOptions,
) -> Result<SynthesizedCompanion, LazyError> {
    let map = RewindMap::extract(main_bytes)?;
    let ordinals = resolve_targets(&map, targets)?;
    let scanned = scan_main(main_bytes, &map, &ordinals)?;
    let CompanionHeader {
        types: comp_types,
        imports,
        imported_funcs,
        copies_table,
        funcs_table,
        guest_tables,
        global_get,
        global_set,
        v128_helpers,
        v128_helper_names,
        copies_base,
    } = build_companion_header(&map, &scanned)?;

    let mut local_copies = BTreeMap::new();
    for (pos, &ordinal) in ordinals.iter().enumerate() {
        local_copies.insert(ordinal, copies_base + pos as u32);
    }
    let mut closure_by_fidx = BTreeMap::new();
    for (ord, entry) in map.closures.iter().enumerate() {
        closure_by_fidx.insert(entry.final_func_idx, ord as u32);
    }
    let mut layout_index = BTreeMap::new();
    let mut layouts = Vec::with_capacity(map.layouts.len());
    for layout in &map.layouts {
        layout_index.insert(layout_key(&layout.types), layouts.len() as u32);
        layouts.push((layout.save_fidx, layout.restore_fidx));
    }

    let env = CompanionEnv {
        funcs_table,
        copies_table,
        guest_tables,
        main_func_sigs: scanned.func_sigs,
        main_type_sigs: scanned.type_sigs,
        closure_by_fidx,
        local_copies,
        global_get,
        global_set,
        layout_index,
        layouts,
    };

    let interrupt_opts = map
        .profile
        .interrupt_profile()
        .map(|profile| InterruptOptions {
            profile,
            interval: map.interval,
            store_notes: None,
            policy: map.policy.interrupt_policy(),
        });
    let growth = interrupt_opts.as_ref().map_or(Growth::default(), |opts| {
        Growth::of(opts, 0, imported_funcs)
    });
    let thresholds = Thresholds {
        input_over_cutoff: false,
        split_above: options.split_copies_above,
        outline_above: options.outline_above,
        compact_up_to: None,
        growth,
    };

    let pass_globals = PassGlobals {
        mode: map.mode_global,
        top: map.top_global,
        chunk: map.chunk_global,
        limit: map.limit_global,
        started: map.started_global,
        arena: map.arena_global,
        abi: map.abi_global,
    };
    let mut shared = Shared::new(
        Levers::default(),
        pass_globals,
        PassFunctions::after(0, &Levers::default()),
        comp_types,
    );

    let mut copy_slots: Vec<(u32, Vec<u8>)> = Vec::with_capacity(ordinals.len());
    let mut prologues: Vec<(usize, Prologue, Option<usize>)> = Vec::new();
    let mut resumes: Vec<((u32, Patched), Option<usize>, u32)> = Vec::new();
    let mut outlined_groups: Vec<(u32, Vec<(u32, Patched)>)> = Vec::new();
    let mut allocations = FuncValidatorAllocations::default();

    for (pos, (&ordinal, target_body)) in ordinals.iter().zip(scanned.target_bodies).enumerate() {
        let entry = &map.closures[ordinal as usize];
        let (validate, body) = target_body
            .ok_or_else(|| LazyError::new(format!("missing code body for ordinal {ordinal}")))?;
        let (params, results) = &env.main_func_sigs[entry.final_func_idx as usize];
        let stripped =
            strip_normal_body(&body, &map, ordinal, entry, params.len() as u32, results)?;
        let clean_body = FunctionBody::new(BinaryReader::new(&stripped.clean_body_bytes, 0));
        let (ir, returned) = ir::build_from_clean_body(
            &scanned.types,
            clean_body,
            validate,
            allocations,
            entry.final_func_idx,
            &stripped.site_op_indices,
        )
        .map_err(|error| LazyError::new(format!("ordinal {ordinal}: {}", error.message)))?;
        allocations = returned;
        if ir.sites.len() != entry.site_count as usize {
            return Err(LazyError::new(format!(
                "ordinal {ordinal}: site count mismatch ({} != {})",
                ir.sites.len(),
                entry.site_count
            )));
        }
        if ir.locals.len() != entry.orig_local_count as usize {
            return Err(LazyError::new(format!(
                "ordinal {ordinal}: local count mismatch ({} != {})",
                ir.locals.len(),
                entry.orig_local_count
            )));
        }
        let (mut plan, site_outer) = emit::plan_structural(&ir, map.tracking());
        validate_and_install_saved(
            ordinal,
            entry,
            &map,
            &ir,
            &mut plan,
            &site_outer,
            &stripped.decoded_saved,
        )?;
        let emitted = emit::companion_copy(&ir, &plan, &mut shared, &env, ordinal, thresholds)?;
        let copy_ty = shared.types.index(params, results)?;
        let group = if emitted.outlined.is_empty() {
            None
        } else {
            let mut funcs = Vec::with_capacity(emitted.outlined.len());
            for Outlined {
                params: p,
                results: r,
                body: b,
            } in emitted.outlined
            {
                let ty = shared.types.index(&p, &r)?;
                funcs.push((ty, b));
            }
            outlined_groups.push((entry.final_func_idx, funcs));
            Some(outlined_groups.len() - 1)
        };
        match emitted.rewind {
            Rewind::Whole(patched) => {
                copy_slots.push((copy_ty, patched.body.into_raw_body()));
            }
            Rewind::Split(split) => {
                let resume_ty = shared.types.index(&split.params, &ir.results)?;
                prologues.push((pos, split.prologue, group));
                resumes.push(((resume_ty, split.resume), group, entry.final_func_idx));
                copy_slots.push((copy_ty, Vec::new()));
            }
            Rewind::Lazy => {
                return Err(LazyError::new("companion emission produced Lazy"));
            }
        }
    }

    let resume_base = copies_base + copy_slots.len() as u32;
    let mut group_first = Vec::with_capacity(outlined_groups.len());
    let mut next_outlined = resume_base + resumes.len() as u32;
    for (_, group) in &outlined_groups {
        group_first.push(next_outlined);
        next_outlined += group.len() as u32;
    }
    let first_of = |group: Option<usize>| group.map_or(0, |g| group_first[g]);

    for (resume_idx, (slot, prologue, group)) in (resume_base..).zip(prologues) {
        copy_slots[slot].1 = prologue.finish(resume_idx, first_of(group));
    }
    let split_copies = resumes.len() as u32;
    let mut resume_sources: Vec<u32> = Vec::with_capacity(resumes.len());
    let mut extra_bodies: Vec<(u32, Vec<u8>)> = Vec::new();
    for ((ty, body), group, source_fidx) in resumes {
        resume_sources.push(source_fidx);
        extra_bodies.push((ty, body.finish(first_of(group))));
    }
    let mut outlined_functions = 0u32;
    let mut outlined_sources: Vec<(u32, u32, usize)> = Vec::new();
    for ((source_fidx, group), first) in outlined_groups.into_iter().zip(group_first) {
        outlined_sources.push((first, source_fidx, group.len()));
        for (ty, body) in group {
            extra_bodies.push((ty, body.finish(first)));
            outlined_functions += 1;
        }
    }

    let mut module = EncModule::new();
    let mut type_section = TypeSection::new();
    for (params, results) in &shared.types.added {
        let p: Vec<wasm_encoder::ValType> = params
            .iter()
            .map(|ty| runtime::encode_type(*ty))
            .collect::<Result<_, _>>()?;
        let r: Vec<wasm_encoder::ValType> = results
            .iter()
            .map(|ty| runtime::encode_type(*ty))
            .collect::<Result<_, _>>()?;
        type_section.ty().function(p, r);
    }
    module.section(&type_section);
    module.section(&imports);

    let mut func_section = FunctionSection::new();
    let mut code_section = CodeSection::new();
    for (ty, body) in v128_helpers
        .into_iter()
        .chain(copy_slots)
        .chain(extra_bodies)
    {
        func_section.function(ty);
        code_section.raw(&body);
    }
    module.section(&func_section);

    let mut export_section = ExportSection::new();
    for (pos, &ordinal) in ordinals.iter().enumerate() {
        let name = format!("{}{ordinal}", abi::COMPANION_COPY_EXPORT_PREFIX);
        export_section.export(&name, ExportKind::Func, copies_base + pos as u32);
    }
    module.section(&export_section);
    module.section(&code_section);

    let uninstrumented = module.finish();
    let mut final_bytes = match interrupt_opts {
        Some(opts) => {
            interrupt::instrument_companion(&uninstrumented, &opts)
                .map_err(|error| {
                    LazyError::new(format!("companion instrumentation failed: {error}"))
                })?
                .bytes
        }
        None => uninstrumented,
    };
    if scanned.func_names.present {
        let added_imports = match map.profile {
            MapProfile::Uninstrumented => 0,
            MapProfile::Ordinary => 1,
            MapProfile::Supervised => 3,
        };
        append_companion_names(
            &mut final_bytes,
            &scanned.func_names,
            &map,
            &ordinals,
            added_imports,
            &v128_helper_names,
            copies_base,
            resume_base,
            &resume_sources,
            &outlined_sources,
        );
    }
    check::written(&final_bytes)
        .map_err(|error| LazyError::new(format!("companion invalid: {error}")))?;

    let (largest_body_bytes, cutoff_breaches) = measure_bodies(&final_bytes);
    Ok(SynthesizedCompanion {
        bytes: final_bytes,
        ordinals,
        largest_body_bytes,
        cutoff_breaches,
        split_copies,
        outlined_functions,
    })
}

fn measure_bodies(wasm: &[u8]) -> (usize, u32) {
    let mut largest = 0usize;
    let mut breaches = 0u32;
    for payload in Parser::new(0).parse_all(wasm) {
        if let Ok(Payload::CodeSectionEntry(body)) = payload {
            let size = (body.range().end - body.range().start) as usize;
            largest = largest.max(size);
            if over_cutoff(size) {
                breaches += 1;
            }
        }
    }
    (largest, breaches)
}

fn resolve_targets(map: &RewindMap, targets: TargetOrdinals<'_>) -> Result<Vec<u32>, LazyError> {
    let is_lazy = |entry: &ClosureEntry| matches!(entry.kind, ClosureKind::Lazy);
    let all = (0..).zip(&map.closures).filter(|(_, entry)| is_lazy(entry));
    let all = all.map(|(ordinal, _)| ordinal);
    match targets {
        TargetOrdinals::All => Ok(all.collect()),
        TargetOrdinals::Subset(slice) => named_targets(map, slice),
        TargetOrdinals::Except(slice) => {
            let named = named_targets(map, slice)?;
            let left = all.filter(|ordinal| named.binary_search(ordinal).is_err());
            Ok(left.collect())
        }
    }
}

/// The ordinals sorted and without duplicates, or why one of them has no copy.
fn named_targets(map: &RewindMap, ordinals: &[u32]) -> Result<Vec<u32>, LazyError> {
    let mut out = Vec::from(ordinals);
    out.sort_unstable();
    out.dedup();
    for &ordinal in &out {
        let entry = map
            .closures
            .get(ordinal as usize)
            .ok_or_else(|| LazyError::new(format!("target ordinal {ordinal} out of range")))?;
        if !matches!(entry.kind, ClosureKind::Lazy) {
            return Err(LazyError::new(format!(
                "target ordinal {ordinal} is not a lazy closure function"
            )));
        }
    }
    Ok(out)
}

struct ScannedMain<'a> {
    types: Types,
    memory: MemoryType,
    type_sigs: Vec<(Vec<ValType>, Vec<ValType>)>,
    func_sigs: Vec<(Vec<ValType>, Vec<ValType>)>,
    tag_sigs: Vec<(Vec<ValType>, Vec<ValType>)>,
    func_names: FunctionNames<'a>,
    target_bodies: Vec<Option<(FuncToValidate<ValidatorResources>, FunctionBody<'a>)>>,
}

/// The names of the copied functions. A program can name a function any number of times, so there
/// is one slot for each function instead of a list of the names read.
#[derive(Default)]
struct FunctionNames<'a> {
    /// The slot of each copied function, by its index in the program.
    slots: BTreeMap<u32, u32>,
    names: Vec<Option<&'a str>>,
    /// Whether the program names any function, copied or not.
    present: bool,
}

impl<'a> FunctionNames<'a> {
    fn new(slots: BTreeMap<u32, u32>, count: usize) -> Self {
        FunctionNames {
            slots,
            names: vec![None; count],
            present: false,
        }
    }

    /// The last name given to a function is the one it keeps.
    fn insert(&mut self, function: u32, name: &'a str) {
        self.present = true;
        if let Some(&slot) = self.slots.get(&function) {
            self.names[slot as usize] = Some(name);
        }
    }

    fn get(&self, function: u32) -> Option<&'a str> {
        let &slot = self.slots.get(&function)?;
        self.names[slot as usize]
    }
}

#[allow(clippy::too_many_arguments)]
fn append_companion_names(
    wasm: &mut Vec<u8>,
    main_names: &FunctionNames<'_>,
    map: &RewindMap,
    ordinals: &[u32],
    added_imports: u32,
    v128_helpers: &[(u32, &'static str)],
    copies_base: u32,
    resume_base: u32,
    resume_sources: &[u32],
    outlined_sources: &[(u32, u32, usize)],
) {
    let mut entries: Vec<(u32, String)> = Vec::new();
    for &(fidx, name) in v128_helpers {
        entries.push((fidx + added_imports, String::from(name)));
    }
    for (pos, &ordinal) in ordinals.iter().enumerate() {
        let source = map.closures[ordinal as usize].final_func_idx;
        if let Some(name) = main_names.get(source) {
            entries.push((
                copies_base + pos as u32 + added_imports,
                format!("{name}{}", runtime::REWIND_COPY_SUFFIX),
            ));
        }
    }
    for (pos, &source) in resume_sources.iter().enumerate() {
        if let Some(name) = main_names.get(source) {
            entries.push((
                resume_base + pos as u32 + added_imports,
                format!("{name}{}", runtime::RESUME_BODY_SUFFIX),
            ));
        }
    }
    for &(first, source, count) in outlined_sources {
        let Some(name) = main_names.get(source) else {
            continue;
        };
        for region in 0..count {
            entries.push((
                first + region as u32 + added_imports,
                format!("{name}{}{region}", runtime::OUTLINED_SUFFIX),
            ));
        }
    }
    if entries.is_empty() {
        return;
    }
    sort_by_key(&mut entries, |(index, _)| u64::from(*index));
    let mut names = NameMap::new();
    for (index, name) in &entries {
        names.append(*index, name);
    }
    let mut section = NameSection::new();
    section.functions(&names);
    section.append_to(wasm);
}

#[derive(Default)]
struct MainScanAcc<'a> {
    type_sigs: Vec<(Vec<ValType>, Vec<ValType>)>,
    func_type_indices: Vec<u32>,
    tag_type_indices: Vec<u32>,
    globals: Vec<GlobalType>,
    tables: Vec<TableType>,
    exports: BTreeMap<&'a str, (ExternalKind, u32)>,
    func_names: FunctionNames<'a>,
    memory: Option<MemoryType>,
    imported_funcs: u32,
    sleep_reserve: bool,
}

impl<'a> MainScanAcc<'a> {
    fn record_payload(&mut self, payload: Payload<'a>) -> Result<(), LazyError> {
        match payload {
            Payload::TypeSection(reader) => self.read_types(reader),
            Payload::ImportSection(reader) => self.read_imports(reader),
            Payload::FunctionSection(reader) => {
                for ty in reader {
                    self.func_type_indices.push(ty?);
                }
                Ok(())
            }
            Payload::TableSection(reader) => {
                for table in reader {
                    self.tables.push(table?.ty);
                }
                Ok(())
            }
            Payload::MemorySection(reader) => {
                for mem in reader {
                    if self.memory.is_some() {
                        return Err(LazyError::new("multi-memory module unsupported"));
                    }
                    self.memory = Some(mem?);
                }
                Ok(())
            }
            Payload::GlobalSection(reader) => {
                for global in reader {
                    self.globals.push(global?.ty);
                }
                Ok(())
            }
            Payload::ExportSection(reader) => {
                for export in reader {
                    let export = export?;
                    self.exports
                        .insert(export.name, (export.kind, export.index));
                }
                Ok(())
            }
            Payload::TagSection(reader) => {
                for tag in reader {
                    self.tag_type_indices.push(tag?.func_type_idx);
                }
                Ok(())
            }
            Payload::CustomSection(reader) => {
                self.read_names(reader);
                Ok(())
            }
            _ => Ok(()),
        }
    }

    fn read_types(&mut self, reader: wasmparser::TypeSectionReader<'a>) -> Result<(), LazyError> {
        for group in reader {
            for sub in group?.into_types() {
                let CompositeInnerType::Func(func) = &sub.composite_type.inner else {
                    return Err(LazyError::new("non-function type in main module"));
                };
                self.type_sigs
                    .push((Vec::from(func.params()), Vec::from(func.results())));
            }
        }
        Ok(())
    }

    fn read_imports(
        &mut self,
        reader: wasmparser::ImportSectionReader<'a>,
    ) -> Result<(), LazyError> {
        for import in reader.into_imports() {
            let import = import?;
            match import.ty {
                TypeRef::Func(ty) | TypeRef::FuncExact(ty) => {
                    self.sleep_reserve |= import.module == abi::HOST_MODULE
                        && import.name == abi::SLEEP_RESERVE_IMPORT;
                    self.func_type_indices.push(ty);
                    self.imported_funcs += 1;
                }
                TypeRef::Table(table) => self.tables.push(table),
                TypeRef::Memory(mem) => {
                    if self.memory.is_some() {
                        return Err(LazyError::new("multi-memory module unsupported"));
                    }
                    self.memory = Some(mem);
                }
                TypeRef::Global(global) => self.globals.push(global),
                TypeRef::Tag(tag) => self.tag_type_indices.push(tag.func_type_idx),
            }
        }
        Ok(())
    }

    fn read_names(&mut self, reader: wasmparser::CustomSectionReader<'a>) {
        if reader.name() != abi::NAME_SECTION {
            return;
        }
        let section = NameSectionReader::new(reader.data_reader());
        for subsection in section.into_iter().flatten() {
            let Name::Function(names) = subsection else {
                continue;
            };
            for naming in names.into_iter().flatten() {
                self.func_names.insert(naming.index, naming.name);
            }
        }
    }
}

fn resolve_sig_list(
    indices: Vec<u32>,
    type_sigs: &[FuncSig],
    label: &str,
) -> Result<Vec<FuncSig>, LazyError> {
    indices
        .into_iter()
        .map(|ty| {
            type_sigs
                .get(ty as usize)
                .cloned()
                .ok_or_else(|| LazyError::new(format!("{label} type index out of range")))
        })
        .collect()
}

fn scan_main<'a>(
    bytes: &'a [u8],
    map: &RewindMap,
    ordinals: &[u32],
) -> Result<ScannedMain<'a>, LazyError> {
    let mut fidx_to_pos = BTreeMap::new();
    for (pos, &ordinal) in ordinals.iter().enumerate() {
        fidx_to_pos.insert(map.closures[ordinal as usize].final_func_idx, pos as u32);
    }
    let mut target_bodies: Vec<Option<(FuncToValidate<ValidatorResources>, FunctionBody<'a>)>> =
        (0..ordinals.len()).map(|_| None).collect();
    let mut validator = Validator::new_with_features(WasmFeatures::all());
    let mut acc = MainScanAcc {
        func_names: FunctionNames::new(fidx_to_pos, ordinals.len()),
        ..MainScanAcc::default()
    };
    let mut defined_index = 0u32;
    let mut types: Option<Types> = None;

    for payload in Parser::new(0).parse_all(bytes) {
        let payload = payload?;
        match validator
            .payload(&payload)
            .map_err(|error| LazyError::new(format!("main module invalid: {error}")))?
        {
            ValidPayload::Func(validate, body) => {
                let fidx = acc.imported_funcs + defined_index;
                defined_index += 1;
                if let Some(&pos) = acc.func_names.slots.get(&fidx) {
                    target_bodies[pos as usize] = Some((validate, body));
                }
            }
            ValidPayload::End(resolved) => types = Some(resolved),
            ValidPayload::Parser(_) => {
                return Err(LazyError::new("nested modules are unsupported"));
            }
            ValidPayload::Ok => acc.record_payload(payload)?,
        }
    }

    let types = types.ok_or_else(|| LazyError::new("main module has no end"))?;
    let memory = acc
        .memory
        .ok_or_else(|| LazyError::new("main module has no memory"))?;
    if acc.func_type_indices.len() as u32 != map.total_functions {
        return Err(LazyError::new(
            "main function count disagrees with rewind_map",
        ));
    }
    if acc.imported_funcs != map.imported_functions {
        return Err(LazyError::new(
            "main imported function count disagrees with rewind_map",
        ));
    }
    if acc.tag_type_indices.len() as u32 != map.tag_count {
        return Err(LazyError::new("main tag count disagrees with rewind_map"));
    }
    let tracked = acc.sleep_reserve && map.profile != MapProfile::Supervised;
    if tracked != map.capture_globals().is_some() {
        return Err(LazyError::new("sleep reserve and capture globals disagree"));
    }
    let func_sigs = resolve_sig_list(acc.func_type_indices, &acc.type_sigs, "function")?;
    let tag_sigs = resolve_sig_list(acc.tag_type_indices, &acc.type_sigs, "tag")?;
    map.validate_bindings(&ModuleBindings {
        globals: &acc.globals,
        tables: &acc.tables,
        func_sigs: &func_sigs,
        exports: &acc.exports,
    })?;
    let type_sigs = acc.type_sigs;
    let func_names = acc.func_names;

    Ok(ScannedMain {
        types,
        memory,
        type_sigs,
        func_sigs,
        tag_sigs,
        func_names,
        target_bodies,
    })
}

enum DecodedSaved {
    Compact(Vec<u32>),
    PerSite(Vec<Vec<u32>>),
}

struct StrippedBody {
    clean_body_bytes: Vec<u8>,
    site_op_indices: Vec<u32>,
    decoded_saved: DecodedSaved,
}

/// Runs the three authoritative normal-body stripping passes:
/// 1. Policy/LEB-accurate interrupt checkpoint stripping.
/// 2. Capture stripping + authoritative site and saved-local extraction.
/// 3. Spill-temp palindrome stripping + declared-local truncation.
fn strip_normal_body(
    body: &FunctionBody<'_>,
    map: &RewindMap,
    ordinal: u32,
    entry: &ClosureEntry,
    param_count: u32,
    results: &[ValType],
) -> Result<StrippedBody, LazyError> {
    let truncated_locals = truncate_declared_locals(body, param_count, entry.orig_local_count)?;
    let mut raw_ops = Vec::new();
    let mut reader = body.get_operators_reader()?;
    while !reader.eof() {
        raw_ops.push(reader.read()?);
    }
    reader.finish()?;

    // Pass 1: interrupt checkpoint stripping.
    let no_interrupt = strip_interrupt_checkpoints(raw_ops, map)?;

    // Pass 2: capture stripping + authoritative site / saved-local decoding.
    let (after_capture, decoded_saved) = if entry.compact {
        strip_compact_captures(&no_interrupt, map, ordinal, entry, results)?
    } else {
        strip_per_site_captures(&no_interrupt, map, ordinal, entry, results)?
    };

    let after_capture = match map.tracking() {
        Some(globals) => tracking::strip(after_capture, globals, map, entry)?,
        None => after_capture,
    };

    // Pass 3: spill-temp palindrome stripping + zero synthetic local verification.
    let clean_ops = strip_spill_palindromes(after_capture, entry.orig_local_count)?;

    let mut site_op_indices = Vec::with_capacity(entry.site_count as usize);
    let mut func = Function::new(truncated_locals);
    for (index, (instruction, is_site)) in clean_ops.iter().enumerate() {
        if *is_site {
            site_op_indices.push(index as u32);
        }
        func.instruction(instruction);
    }
    if site_op_indices.len() != entry.site_count as usize {
        return Err(LazyError::new(format!(
            "ordinal {ordinal}: stripped {} sites, expected {}",
            site_op_indices.len(),
            entry.site_count
        )));
    }
    Ok(StrippedBody {
        clean_body_bytes: func.into_raw_body(),
        site_op_indices,
        decoded_saved,
    })
}

/// Truncates a body's declared locals back to `orig_local_count - param_count`, accurately
/// splitting any merged `(count, ValType)` run.
fn truncate_declared_locals(
    body: &FunctionBody<'_>,
    param_count: u32,
    orig_local_count: u32,
) -> Result<Vec<(u32, wasm_encoder::ValType)>, LazyError> {
    let mut remaining = orig_local_count
        .checked_sub(param_count)
        .ok_or_else(|| LazyError::new("orig_local_count < param_count"))?;
    let mut out = Vec::new();
    let mut reader = body.get_locals_reader()?;
    for _ in 0..reader.get_count() {
        let (count, ty) = reader.read()?;
        if remaining == 0 {
            continue;
        }
        let take = count.min(remaining);
        out.push((take, runtime::encode_type(ty)?));
        remaining -= take;
    }
    if remaining != 0 {
        return Err(LazyError::new(
            "body declares fewer locals than orig_local_count",
        ));
    }
    Ok(out)
}

/// Pass 1: strips entry and loop interrupt checkpoints using exact structural operator matching.
fn strip_interrupt_checkpoints<'a>(
    mut ops: Vec<Operator<'a>>,
    map: &RewindMap,
) -> Result<Vec<Operator<'a>>, LazyError> {
    if map.profile == MapProfile::Uninstrumented {
        return Ok(ops);
    }
    let countdown = map
        .countdown_global
        .ok_or_else(|| LazyError::new("instrumented map missing countdown_global"))?;
    let fatal = map
        .fatal_fidx
        .ok_or_else(|| LazyError::new("instrumented map missing fatal_fidx"))?;
    let interval = map.interval as i32;

    let mut pos = match map.policy {
        MapPolicy::Entry => consume_host_check(&ops, 0, fatal)?,
        MapPolicy::Countdown if checks_in(&ops, countdown) => {
            consume_countdown_checkpoint(&ops, 0, countdown, fatal, interval)?
        }
        MapPolicy::Countdown => 0,
    };

    let mut out = Vec::with_capacity(ops.len());
    while pos < ops.len() {
        // Every later read is past `pos`.
        let op = core::mem::replace(&mut ops[pos], Operator::Nop);
        pos += 1;
        let is_loop = matches!(op, Operator::Loop { .. });
        if is_forbidden_interrupt_op(&op, countdown, fatal) {
            return Err(LazyError::new(
                "unexpected countdown or fatal reference after interrupt stripping",
            ));
        }
        out.push(op);
        if is_loop {
            pos = consume_countdown_checkpoint(&ops, pos, countdown, fatal, interval)?;
        }
    }
    Ok(out)
}

/// Whether a function checks in as it is entered. Not all do, and only a check reads the countdown.
fn checks_in(ops: &[Operator<'_>], countdown: u32) -> bool {
    matches!(ops.first(), Some(Operator::GlobalGet { global_index }) if *global_index == countdown)
}

fn is_forbidden_interrupt_op(op: &Operator<'_>, countdown: u32, fatal: u32) -> bool {
    match *op {
        Operator::GlobalGet { global_index } | Operator::GlobalSet { global_index } => {
            global_index == countdown
        }
        Operator::Call { function_index } => function_index == fatal,
        _ => false,
    }
}

fn consume_host_check(ops: &[Operator<'_>], pos: usize, fatal: u32) -> Result<usize, LazyError> {
    let slice = ops
        .get(pos..pos + 4)
        .ok_or_else(|| LazyError::new("truncated host_check sequence"))?;
    let matches = matches!(
        slice,
        [
            Operator::Call { function_index },
            Operator::If { blockty: BlockType::Empty },
            Operator::Unreachable,
            Operator::End,
        ] if *function_index == fatal
    );
    if !matches {
        return Err(LazyError::new("expected host_check interrupt prologue"));
    }
    Ok(pos + 4)
}

fn consume_countdown_checkpoint(
    ops: &[Operator<'_>],
    pos: usize,
    countdown: u32,
    fatal: u32,
    interval: i32,
) -> Result<usize, LazyError> {
    let slice = ops
        .get(pos..pos + 14)
        .ok_or_else(|| LazyError::new("truncated countdown checkpoint"))?;
    let head_ok = matches!(
        &slice[..9],
        [
            Operator::GlobalGet { global_index: g0 },
            Operator::I32Const { value: 1 },
            Operator::I32Sub,
            Operator::GlobalSet { global_index: g1 },
            Operator::GlobalGet { global_index: g2 },
            Operator::I32Eqz,
            Operator::If { blockty: BlockType::Empty },
            Operator::I32Const { value: reset },
            Operator::GlobalSet { global_index: g3 },
        ] if *g0 == countdown
            && *g1 == countdown
            && *g2 == countdown
            && *g3 == countdown
            && *reset == interval
    );
    if !head_ok {
        return Err(LazyError::new("expected countdown checkpoint header"));
    }
    let after_check = consume_host_check(ops, pos + 9, fatal)?;
    if !matches!(ops.get(after_check), Some(Operator::End)) {
        return Err(LazyError::new(
            "expected closing End on countdown checkpoint",
        ));
    }
    Ok(after_check + 1)
}

/// Pass 2 (per-site form): strips each `post_check` and decodes exact per-site saved locals.
fn strip_per_site_captures<'a>(
    ops: &[Operator<'a>],
    map: &RewindMap,
    ordinal: u32,
    entry: &ClosureEntry,
    results: &[ValType],
) -> Result<(Vec<(Instruction<'a>, bool)>, DecodedSaved), LazyError> {
    let mode = map.mode_global;
    let mut out: Vec<(Instruction<'a>, bool)> = Vec::with_capacity(ops.len());
    let mut per_site: Vec<Vec<u32>> = Vec::with_capacity(entry.site_count as usize);
    let mut pos = 0usize;
    while pos < ops.len() {
        if matches!(ops[pos], Operator::GlobalGet { global_index } if global_index == mode) {
            let expected_site = per_site.len() as u32;
            let layout_id = entry
                .layout_for_site(expected_site)
                .ok_or_else(|| LazyError::new("extra per-site capture beyond site_count"))?;
            let expected_save = map.layouts[layout_id as usize].save_fidx;
            let prev = out
                .last_mut()
                .ok_or_else(|| LazyError::new("capture has no preceding site call"))?;
            if prev.1 || !is_call_instruction(&prev.0) {
                return Err(LazyError::new(
                    "capture does not immediately follow a call instruction",
                ));
            }
            prev.1 = true;
            let (saved_locals, next_pos) =
                parse_per_site_capture(ops, pos, expected_site, ordinal, expected_save, results)?;
            per_site.push(saved_locals);
            pos = next_pos;
            continue;
        }
        let ins = reencode_op(&ops[pos])?;
        out.push((ins, false));
        pos += 1;
    }
    if per_site.len() != entry.site_count as usize {
        return Err(LazyError::new(format!(
            "ordinal {ordinal}: decoded {} per-site captures, expected {}",
            per_site.len(),
            entry.site_count
        )));
    }
    Ok((out, DecodedSaved::PerSite(per_site)))
}

fn parse_per_site_capture(
    ops: &[Operator<'_>],
    pos: usize,
    expected_site: u32,
    ordinal: u32,
    expected_save: u32,
    results: &[ValType],
) -> Result<(Vec<u32>, usize), LazyError> {
    // GlobalGet(mode), If(Empty), I32Const(site_id), LocalGet*, I32Const(ordinal),
    // Call(save_L), zeros..., Return, End.
    if !matches!(
        ops.get(pos + 1),
        Some(Operator::If {
            blockty: BlockType::Empty
        })
    ) {
        return Err(LazyError::new("expected If(Empty) after GlobalGet(mode)"));
    }
    if !matches!(
        ops.get(pos + 2),
        Some(Operator::I32Const { value }) if *value as u32 == expected_site
    ) {
        return Err(LazyError::new("per-site capture site_id mismatch"));
    }
    let mut cursor = pos + 3;
    let mut locals = Vec::new();
    while let Some(Operator::LocalGet { local_index }) = ops.get(cursor) {
        locals.push(*local_index);
        cursor += 1;
    }
    if !matches!(
        ops.get(cursor),
        Some(Operator::I32Const { value }) if *value as u32 == ordinal
    ) {
        return Err(LazyError::new("per-site capture ordinal mismatch"));
    }
    cursor += 1;
    if !matches!(
        ops.get(cursor),
        Some(Operator::Call { function_index }) if *function_index == expected_save
    ) {
        return Err(LazyError::new("per-site capture save helper mismatch"));
    }
    cursor += 1;
    for &ty in results {
        let op = ops
            .get(cursor)
            .ok_or_else(|| LazyError::new("truncated capture zeros"))?;
        if !is_typed_zero(op, ty) {
            return Err(LazyError::new("per-site capture typed zero mismatch"));
        }
        cursor += 1;
    }
    if !matches!(ops.get(cursor), Some(Operator::Return)) {
        return Err(LazyError::new("expected Return at end of per-site capture"));
    }
    cursor += 1;
    if !matches!(ops.get(cursor), Some(Operator::End)) {
        return Err(LazyError::new("expected End at end of per-site capture"));
    }
    Ok((locals, cursor + 1))
}

fn try_strip_compact_marker(
    ops: &[Operator<'_>],
    pos: usize,
    mode: u32,
    next_site: u32,
    inner_depth: u32,
    out: &mut [(Instruction<'_>, bool)],
) -> Result<bool, LazyError> {
    if !matches!(ops.get(pos), Some(Operator::I32Const { value }) if *value as u32 == next_site)
        || !matches!(
            ops.get(pos + 1),
            Some(Operator::GlobalGet { global_index }) if *global_index == mode
        )
    {
        return Ok(false);
    }
    if !matches!(
        ops.get(pos + 2),
        Some(Operator::BrIf { relative_depth }) if *relative_depth == inner_depth
    ) {
        return Err(LazyError::new("compact site marker BrIf depth mismatch"));
    }
    if !matches!(ops.get(pos + 3), Some(Operator::Drop)) {
        return Err(LazyError::new("compact site marker missing trailing Drop"));
    }
    let prev = out
        .last_mut()
        .ok_or_else(|| LazyError::new("compact site marker has no preceding call"))?;
    if prev.1 || !is_call_instruction(&prev.0) {
        return Err(LazyError::new(
            "compact site marker does not follow a call instruction",
        ));
    }
    prev.1 = true;
    Ok(true)
}

fn rewrite_unwrapped_op<'a>(
    op: &Operator<'a>,
    inner_depth: &mut u32,
) -> Result<Instruction<'a>, LazyError> {
    match op {
        Operator::End => {
            *inner_depth -= 1;
            Ok(Instruction::End)
        }
        Operator::Block { .. } | Operator::Loop { .. } | Operator::If { .. } => {
            *inner_depth += 1;
            reencode_op(op)
        }
        Operator::TryTable { try_table } => {
            let ty = Remap::identity()
                .block_type(try_table.ty)
                .map_err(|_| LazyError::new("unencodable try_table block type"))?;
            let catches = try_table
                .catches
                .iter()
                .map(|&catch| unwrap_catch(catch, *inner_depth))
                .collect::<Result<Vec<_>, _>>()?;
            *inner_depth += 1;
            Ok(Instruction::TryTable(ty, Cow::Owned(catches)))
        }
        Operator::Br { relative_depth } => Ok(Instruction::Br(unwrap_depth(
            *relative_depth,
            *inner_depth,
        )?)),
        Operator::BrIf { relative_depth } => Ok(Instruction::BrIf(unwrap_depth(
            *relative_depth,
            *inner_depth,
        )?)),
        Operator::BrTable { targets } => {
            let mut depths = Vec::new();
            for target in targets.targets() {
                depths.push(unwrap_depth(target?, *inner_depth)?);
            }
            let default = unwrap_depth(targets.default(), *inner_depth)?;
            Ok(Instruction::BrTable(Cow::Owned(depths), default))
        }
        other => reencode_op(other),
    }
}

/// Pass 2 (compact form): strips each 4-instruction site marker (including its `drop`) and the
/// trailing `return`, decodes the union saved locals from the epilogue, and unwraps `$capture`
/// decrementing crossing branch depths (including `try_table` catch labels at `inner_depth`).
fn strip_compact_captures<'a>(
    ops: &[Operator<'a>],
    map: &RewindMap,
    ordinal: u32,
    entry: &ClosureEntry,
    results: &[ValType],
) -> Result<(Vec<(Instruction<'a>, bool)>, DecodedSaved), LazyError> {
    let mode = map.mode_global;
    if !matches!(
        ops.first(),
        Some(Operator::Block {
            blockty: BlockType::Type(ValType::I32)
        })
    ) {
        return Err(LazyError::new(
            "compact body missing outer Block(result i32)",
        ));
    }
    let mut out: Vec<(Instruction<'a>, bool)> = Vec::with_capacity(ops.len());
    let mut pos = 1usize;
    let mut inner_depth = 0u32;
    let mut next_site = 0u32;
    let epilogue_start;
    loop {
        let op = ops
            .get(pos)
            .ok_or_else(|| LazyError::new("unterminated compact $capture block"))?;
        if try_strip_compact_marker(ops, pos, mode, next_site, inner_depth, &mut out)? {
            next_site += 1;
            pos += 4;
            continue;
        }
        if matches!(op, Operator::GlobalGet { global_index } if *global_index == mode) {
            return Err(LazyError::new("unexpected GlobalGet(mode) in compact body"));
        }
        if matches!(op, Operator::End) && inner_depth == 0 {
            let trailing = out
                .pop()
                .ok_or_else(|| LazyError::new("empty compact $capture block"))?;
            if trailing.1 || !matches!(trailing.0, Instruction::Return) {
                return Err(LazyError::new(
                    "compact $capture block missing trailing Return",
                ));
            }
            epilogue_start = pos + 1;
            break;
        }
        out.push((rewrite_unwrapped_op(op, &mut inner_depth)?, false));
        pos += 1;
    }

    if next_site != entry.site_count {
        return Err(LazyError::new(format!(
            "ordinal {ordinal}: decoded {next_site} compact sites, expected {}",
            entry.site_count
        )));
    }

    // Parse compact epilogue: LocalGet*, I32Const(ordinal), Call(save_L), zeros..., End.
    let layout_id = entry
        .layout_for_site(0)
        .ok_or_else(|| LazyError::new("compact entry missing layout"))?;
    let expected_save = map.layouts[layout_id as usize].save_fidx;
    let mut cursor = epilogue_start;
    let mut union_locals = Vec::new();
    while let Some(Operator::LocalGet { local_index }) = ops.get(cursor) {
        union_locals.push(*local_index);
        cursor += 1;
    }
    if !matches!(
        ops.get(cursor),
        Some(Operator::I32Const { value }) if *value as u32 == ordinal
    ) {
        return Err(LazyError::new("compact epilogue ordinal mismatch"));
    }
    cursor += 1;
    if !matches!(
        ops.get(cursor),
        Some(Operator::Call { function_index }) if *function_index == expected_save
    ) {
        return Err(LazyError::new("compact epilogue save helper mismatch"));
    }
    cursor += 1;
    for &ty in results {
        let op = ops
            .get(cursor)
            .ok_or_else(|| LazyError::new("truncated compact epilogue zeros"))?;
        if !is_typed_zero(op, ty) {
            return Err(LazyError::new("compact epilogue typed zero mismatch"));
        }
        cursor += 1;
    }
    if !matches!(ops.get(cursor), Some(Operator::End)) || cursor + 1 != ops.len() {
        return Err(LazyError::new("compact epilogue trailing operators"));
    }

    // Re-add the function's closing End.
    out.push((Instruction::End, false));
    Ok((out, DecodedSaved::Compact(union_locals)))
}

fn unwrap_depth(depth: u32, inner_depth: u32) -> Result<u32, LazyError> {
    if depth == inner_depth {
        return Err(LazyError::new(
            "unexpected guest branch targeting compact $capture block",
        ));
    }
    if depth > inner_depth {
        return Ok(depth - 1);
    }
    Ok(depth)
}

fn unwrap_catch(catch: Catch, inner_depth: u32) -> Result<EncCatch, LazyError> {
    Ok(match catch {
        Catch::One { tag, label } => EncCatch::One {
            tag,
            label: unwrap_depth(label, inner_depth)?,
        },
        Catch::OneRef { tag, label } => EncCatch::OneRef {
            tag,
            label: unwrap_depth(label, inner_depth)?,
        },
        Catch::All { label } => EncCatch::All {
            label: unwrap_depth(label, inner_depth)?,
        },
        Catch::AllRef { label } => EncCatch::AllRef {
            label: unwrap_depth(label, inner_depth)?,
        },
    })
}

/// Pass 3: strips `copy_beneath`/`copy_outer` spill-temp palindromes
/// `LocalSet(t_1)..LocalSet(t_m), LocalTee(t_0), LocalGet(t_m)..LocalGet(t_1)` where every
/// `t_i >= orig_local_count`, and verifies no synthetic local references remain.
fn strip_spill_palindromes<'a>(
    ops: Vec<(Instruction<'a>, bool)>,
    orig_local_count: u32,
) -> Result<Vec<(Instruction<'a>, bool)>, LazyError> {
    let mut remove = vec![false; ops.len()];
    let mut pos = 0usize;
    while pos < ops.len() {
        let (Instruction::LocalTee(t0), false) = ops[pos] else {
            pos += 1;
            continue;
        };
        if t0 < orig_local_count {
            pos += 1;
            continue;
        }
        let mut radius = 0usize;
        while pos > radius && pos + radius + 1 < ops.len() {
            let left = pos - radius - 1;
            let right = pos + radius + 1;
            if remove[left] || remove[right] {
                break;
            }
            let (Instruction::LocalSet(sl), false) = ops[left] else {
                break;
            };
            let (Instruction::LocalGet(sr), false) = ops[right] else {
                break;
            };
            if sl != sr || sl < orig_local_count {
                break;
            }
            radius += 1;
        }
        let after = pos + radius + 1;
        let followed_by_target = ops.get(after).is_some_and(|(ins, _)| {
            matches!(
                ins,
                Instruction::Call(_)
                    | Instruction::CallIndirect { .. }
                    | Instruction::Block(_)
                    | Instruction::Loop(_)
                    | Instruction::If(_)
                    | Instruction::TryTable(_, _)
            )
        });
        if !followed_by_target {
            return Err(LazyError::new(
                "spill-temp palindrome does not precede a site call or construct opener",
            ));
        }
        for flag in &mut remove[pos - radius..=pos + radius] {
            *flag = true;
        }
        pos = after;
    }

    let mut clean = Vec::with_capacity(ops.len());
    for (item, removed) in ops.into_iter().zip(remove) {
        if removed {
            continue;
        }
        if let Instruction::LocalGet(l) | Instruction::LocalSet(l) | Instruction::LocalTee(l) =
            item.0
            && l >= orig_local_count
        {
            return Err(LazyError::new(format!(
                "synthetic local {l} (>= {orig_local_count}) survived stripping"
            )));
        }
        clean.push(item);
    }
    Ok(clean)
}

/// Validates decoded saved sets against `plan` and `map` (strictly distinguishing compact union
/// spills vs per-site spills per P1 #1) and installs them into `plan.site_saved` + rebuilds
/// `plan.groups` / `plan.group_of`.
fn validate_and_install_saved(
    ordinal: u32,
    entry: &ClosureEntry,
    map: &RewindMap,
    ir: &ir::FunctionIr<'_>,
    plan: &mut emit::Plan,
    site_outer: &[Vec<u32>],
    decoded: &DecodedSaved,
) -> Result<(), LazyError> {
    let orig_local_count = entry.orig_local_count;
    let site_count = entry.site_count as usize;
    match decoded {
        DecodedSaved::Compact(locals) => {
            // Compact mode: validate synthetic locals against the sorted deduplicated union
            // across ALL sites of `site_temps[s].beneath` and `site_outer[s]`.
            let mut expected_synth: Vec<u32> = (0..site_count)
                .flat_map(|s| {
                    plan.site_temps[s]
                        .beneath
                        .iter()
                        .chain(&site_outer[s])
                        .copied()
                })
                .collect();
            expected_synth.sort_unstable();
            expected_synth.dedup();

            let layout_id = entry
                .layout_for_site(0)
                .ok_or_else(|| LazyError::new("compact entry missing layout"))?;
            let expected_types = &map.layouts[layout_id as usize].types;
            let union = validate_saved_list(
                ordinal,
                orig_local_count,
                ir,
                plan,
                locals,
                &expected_synth,
                expected_types,
            )?;
            plan.install_site_saved(vec![union; site_count]);
        }
        DecodedSaved::PerSite(per_site) => {
            if per_site.len() != site_count {
                return Err(LazyError::new("per-site saved count mismatch"));
            }
            let mut site_saved = Vec::with_capacity(site_count);
            for (site, locals) in per_site.iter().enumerate() {
                let mut expected_synth: Vec<u32> = plan.site_temps[site]
                    .beneath
                    .iter()
                    .chain(&site_outer[site])
                    .copied()
                    .collect();
                expected_synth.sort_unstable();
                expected_synth.dedup();
                let layout_id = entry
                    .layout_for_site(site as u32)
                    .ok_or_else(|| LazyError::new("missing per-site layout"))?;
                let expected_types = &map.layouts[layout_id as usize].types;
                let saved = validate_saved_list(
                    ordinal,
                    orig_local_count,
                    ir,
                    plan,
                    locals,
                    &expected_synth,
                    expected_types,
                )?;
                site_saved.push(saved);
            }
            plan.install_site_saved(site_saved);
        }
    }
    Ok(())
}

fn validate_saved_list(
    ordinal: u32,
    orig_local_count: u32,
    ir: &ir::FunctionIr<'_>,
    plan: &emit::Plan,
    locals: &[u32],
    expected_synth: &[u32],
    expected_types: &[ValType],
) -> Result<Vec<(u32, ValType)>, LazyError> {
    let mut synth = Vec::new();
    let mut typed = Vec::with_capacity(locals.len());
    let mut prev_key: Option<(u8, u32)> = None;
    for &local in locals {
        let ty = plan.local_type(ir, local).ok_or_else(|| {
            LazyError::new(format!(
                "ordinal {ordinal}: saved local {local} out of range"
            ))
        })?;
        if crate::admit::is_reference(ty) {
            return Err(LazyError::new(format!(
                "ordinal {ordinal}: saved local {local} has reference type"
            )));
        }
        let key = (type_rank(ty), local);
        if prev_key.is_some_and(|prev| key <= prev) {
            return Err(LazyError::new(format!(
                "ordinal {ordinal}: saved locals not strictly canonical"
            )));
        }
        prev_key = Some(key);
        if local >= orig_local_count {
            synth.push(local);
        }
        typed.push((local, ty));
    }
    synth.sort_unstable();
    let before_dedup = synth.len();
    synth.dedup();
    if synth.len() != before_dedup || synth != expected_synth {
        return Err(LazyError::new(format!(
            "ordinal {ordinal}: synthetic saved locals {synth:?} != expected {expected_synth:?}"
        )));
    }
    if types_of(&typed) != expected_types {
        return Err(LazyError::new(format!(
            "ordinal {ordinal}: saved layout types disagree with rewind_map"
        )));
    }
    Ok(typed)
}

fn is_call_instruction(ins: &Instruction<'_>) -> bool {
    matches!(ins, Instruction::Call(_) | Instruction::CallIndirect { .. })
}

fn reencode_op<'a>(op: &Operator<'a>) -> Result<Instruction<'a>, LazyError> {
    Remap::identity()
        .operator(op)
        .ok_or_else(|| LazyError::new("failed to re-encode stripped operator"))
}

fn is_typed_zero(op: &Operator<'_>, ty: ValType) -> bool {
    match (op, ty) {
        (Operator::I32Const { value: 0 }, ValType::I32) => true,
        (Operator::I64Const { value: 0 }, ValType::I64) => true,
        (Operator::F32Const { value }, ValType::F32) => value.bits() == 0,
        (Operator::F64Const { value }, ValType::F64) => value.bits() == 0,
        (Operator::V128Const { value }, ValType::V128) => value.bytes() == &[0u8; 16],
        (Operator::RefNull { hty }, ValType::Ref(reference)) => *hty == reference.heap_type(),
        _ => false,
    }
}
