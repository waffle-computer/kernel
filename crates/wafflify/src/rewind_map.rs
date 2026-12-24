//! The `wafflify.rewind_map` custom section (ABI revision 2): post-instrumentation metadata
//! describing `main.wasm`'s capture plan, tables, tags, global accessors, layouts, and closure
//! ordinals so companions can be synthesized on demand and arenas can be walked safely.

use crate::abi;
use crate::capture::Pair;
use crate::interrupt::{MAX_INTERVAL, Policy, Profile};
use crate::runtime;
use alloc::collections::BTreeMap;
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;
use wasm_encoder::Encode;
use wasmparser::{BinaryReader, ExternalKind, GlobalType, Parser, Payload, TableType, ValType};

/// Numeric value type byte encodings (standard WebAssembly value type bytes).
const VAL_I32: u8 = 0x7f;
const VAL_I64: u8 = 0x7e;
const VAL_F32: u8 = 0x7d;
const VAL_F64: u8 = 0x7c;
const VAL_V128: u8 = 0x7b;

/// Hard decode bounds so hostile custom sections cannot exhaust memory.
const MAX_SAVED_GLOBALS: u32 = 1_000_000;
const MAX_ACCESSOR_ENTRIES: u32 = 1_000_000;
const MAX_GUEST_TABLES: u32 = 100_000;
const MAX_LAYOUTS: u32 = 1_000_000;
const MAX_LAYOUT_VALUES: u32 = 1_000_000;
const MAX_CLOSURES: u32 = 1_000_000;
const MAX_SITES_PER_CLOSURE: u32 = 1_000_000;

/// Hole bitmask flags in the header.
const HOLE_FATAL: u8 = 1 << 0;
const HOLE_RAW_WAITS: u8 = 1 << 1;
const HOLE_START: u8 = 1 << 2;
const HOLE_START_WRAPPER: u8 = 1 << 3;
const HOLE_FLAGS_MASK: u8 = HOLE_FATAL | HOLE_RAW_WAITS | HOLE_START | HOLE_START_WRAPPER;

/// Optional pass-function bitmask flags.
const OPT_RECORD_HELPERS: u8 = 1 << 0;
const OPT_THREAD_ROOT: u8 = 1 << 1;
const OPT_WAIT_WRAPPERS: u8 = 1 << 2;
const OPT_FLAGS_MASK: u8 = OPT_RECORD_HELPERS | OPT_THREAD_ROOT | OPT_WAIT_WRAPPERS;

/// Closure entry flags.
const CLOSURE_LAZY: u8 = 1 << 0;
const CLOSURE_EAGER: u8 = 1 << 1;
const CLOSURE_COMPACT: u8 = 1 << 2;
const CLOSURE_ALL_LIVE: u8 = 1 << 3;
const CLOSURE_FLAGS_MASK: u8 = CLOSURE_LAZY | CLOSURE_EAGER | CLOSURE_COMPACT | CLOSURE_ALL_LIVE;

/// The interrupt profile recorded in `wafflify.rewind_map`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum MapProfile {
    /// Emitted only by standalone `wafflify::transform`; refused by runtime admission.
    Uninstrumented = 0,
    Ordinary = 1,
    Supervised = 2,
}

impl MapProfile {
    fn from_byte(byte: u8) -> Result<Self, RewindMapError> {
        match byte {
            0 => Ok(MapProfile::Uninstrumented),
            1 => Ok(MapProfile::Ordinary),
            2 => Ok(MapProfile::Supervised),
            _ => Err(RewindMapError::new(format!(
                "invalid interrupt profile {byte}"
            ))),
        }
    }

    pub fn interrupt_profile(self) -> Option<Profile> {
        match self {
            MapProfile::Uninstrumented => None,
            MapProfile::Ordinary => Some(Profile::Ordinary),
            MapProfile::Supervised => Some(Profile::Supervised),
        }
    }
}

/// The interrupt policy recorded in `wafflify.rewind_map`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum MapPolicy {
    Countdown = 0,
    Entry = 1,
}

impl MapPolicy {
    fn from_byte(byte: u8) -> Result<Self, RewindMapError> {
        match byte {
            0 => Ok(MapPolicy::Countdown),
            1 => Ok(MapPolicy::Entry),
            _ => Err(RewindMapError::new(format!(
                "invalid interrupt policy {byte}"
            ))),
        }
    }

    pub fn from_interrupt(policy: Policy) -> Self {
        match policy {
            Policy::Circles | Policy::Countdown => MapPolicy::Countdown,
            Policy::Entry => MapPolicy::Entry,
        }
    }

    pub fn interrupt_policy(self) -> Policy {
        match self {
            MapPolicy::Countdown => Policy::Countdown,
            MapPolicy::Entry => Policy::Entry,
        }
    }
}

/// The five numeric global kinds exported through indexed accessors, in wire order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NumericType {
    I32 = 0,
    I64 = 1,
    F32 = 2,
    F64 = 3,
    V128 = 4,
}

impl NumericType {
    pub const ALL: [NumericType; 5] = [
        NumericType::I32,
        NumericType::I64,
        NumericType::F32,
        NumericType::F64,
        NumericType::V128,
    ];

    pub fn from_val_type(ty: ValType) -> Option<Self> {
        match ty {
            ValType::I32 => Some(NumericType::I32),
            ValType::I64 => Some(NumericType::I64),
            ValType::F32 => Some(NumericType::F32),
            ValType::F64 => Some(NumericType::F64),
            ValType::V128 => Some(NumericType::V128),
            ValType::Ref(_) => None,
        }
    }

    pub fn val_type(self) -> ValType {
        match self {
            NumericType::I32 => ValType::I32,
            NumericType::I64 => ValType::I64,
            NumericType::F32 => ValType::F32,
            NumericType::F64 => ValType::F64,
            NumericType::V128 => ValType::V128,
        }
    }

    pub fn get_export_name(self) -> &'static str {
        match self {
            NumericType::I32 => abi::GET_I32_EXPORT,
            NumericType::I64 => abi::GET_I64_EXPORT,
            NumericType::F32 => abi::GET_F32_EXPORT,
            NumericType::F64 => abi::GET_F64_EXPORT,
            NumericType::V128 => abi::GET_V128_LO_EXPORT,
        }
    }

    pub fn set_export_name(self) -> &'static str {
        match self {
            NumericType::I32 => abi::SET_I32_EXPORT,
            NumericType::I64 => abi::SET_I64_EXPORT,
            NumericType::F32 => abi::SET_F32_EXPORT,
            NumericType::F64 => abi::SET_F64_EXPORT,
            NumericType::V128 => abi::SET_V128_EXPORT,
        }
    }
}

/// Indexed global accessor bindings for one numeric type.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TypeAccessors {
    /// Getter function index (`get_v128_lo` for `V128`), when `get_globals` is non-empty.
    pub get_fidx: Option<u32>,
    /// High-lane getter function index (`get_v128_hi`), present only for `V128` when non-empty.
    pub get_hi_fidx: Option<u32>,
    /// Sorted global indices reachable via the getter (slot index = position in this slice).
    pub get_globals: Vec<u32>,
    /// Setter function index, when `set_globals` is non-empty.
    pub set_fidx: Option<u32>,
    /// Sorted mutable global indices reachable via the setter.
    pub set_globals: Vec<u32>,
}

/// A guest table exported as `__wafflify_table_<table_idx>` with its exact declared limits.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GuestTable {
    pub table_idx: u32,
    pub minimum: u32,
    pub maximum: Option<u32>,
}

/// One record layout in `main.wasm`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LayoutEntry {
    pub save_fidx: u32,
    pub restore_fidx: u32,
    pub record_bytes: u32,
    pub types: Vec<ValType>,
}

/// How one closure ordinal's rewind copy is provided.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClosureKind {
    /// No live site (`site_count == 0`): no copy exists, slot stays `ref.null func`.
    Untouched,
    /// Rewind copy emitted eagerly in `main.wasm` at `copy_fidx`.
    Eager { copy_fidx: u32 },
    /// Rewind copy synthesized on demand from `main.wasm`'s normal body.
    Lazy,
}

/// Metadata for one closure ordinal (`0..closure_count`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClosureEntry {
    pub final_func_idx: u32,
    pub kind: ClosureKind,
    pub compact: bool,
    pub all_live: bool,
    pub orig_local_count: u32,
    pub site_count: u32,
    /// Layout ID per site: 1 entry when `compact`, `site_count` entries when `!compact`,
    /// empty when `site_count == 0`.
    pub site_layouts: Vec<u32>,
}

impl ClosureEntry {
    /// Layout ID for `site_id`, or `None` if `site_id >= site_count`.
    pub fn layout_for_site(&self, site_id: u32) -> Option<u32> {
        if site_id >= self.site_count {
            return None;
        }
        if self.compact {
            return self.site_layouts.first().copied();
        }
        self.site_layouts.get(site_id as usize).copied()
    }
}

/// Complete post-instrumentation metadata written to `wafflify.rewind_map`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RewindMap {
    pub abi_revision: u32,
    pub profile: MapProfile,
    pub policy: MapPolicy,
    pub interval: u32,
    pub total_functions: u32,
    pub imported_functions: u32,
    pub fatal_fidx: Option<u32>,
    pub raw_wait_fidxs: Option<[u32; 2]>,
    pub start_fidx: Option<u32>,
    pub start_wrapper_fidx: Option<u32>,
    pub mode_global: u32,
    pub top_global: u32,
    pub chunk_global: u32,
    pub limit_global: u32,
    pub started_global: u32,
    pub arena_global: u32,
    pub abi_global: u32,
    pub countdown_global: Option<u32>,
    pub globals_payload_bytes: u32,
    pub saved_globals: Vec<(u32, ValType)>,
    pub accessors: [TypeAccessors; 5],
    pub leaf_fidx: u32,
    pub root_wrapper_fidx: u32,
    pub rewind_fidx: u32,
    pub grow_fidx: u32,
    pub pop_chunk_fidx: u32,
    pub record_helpers: Option<[u32; 2]>,
    pub thread_roots: Option<[u32; 2]>,
    pub wait_wrappers: Option<[u32; 2]>,
    pub copies_table_idx: u32,
    pub funcs_table_idx: u32,
    pub guest_tables: Vec<GuestTable>,
    pub tag_count: u32,
    pub layouts: Vec<LayoutEntry>,
    pub closures: Vec<ClosureEntry>,
}

/// Pre-instrumentation metadata produced by `transform_before` and finalized by
/// `interrupt::instrument_transformed` or standalone `transform`.
#[derive(Clone, Debug)]
pub struct RewindMapDraft {
    pub total_functions: u32,
    pub imported_functions: u32,
    pub start_fidx: Option<u32>,
    pub mode_global: u32,
    pub top_global: u32,
    pub chunk_global: u32,
    pub limit_global: u32,
    pub started_global: u32,
    pub arena_global: u32,
    pub abi_global: u32,
    pub globals_payload_bytes: u32,
    pub saved_globals: Vec<(u32, ValType)>,
    pub accessors: [TypeAccessors; 5],
    pub leaf_fidx: u32,
    pub root_wrapper_fidx: u32,
    pub rewind_fidx: u32,
    pub grow_fidx: u32,
    pub pop_chunk_fidx: u32,
    pub record_helpers: Option<[u32; 2]>,
    pub thread_roots: Option<[u32; 2]>,
    pub copies_table_idx: u32,
    pub guest_tables: Vec<GuestTable>,
    pub tag_count: u32,
    pub layouts: Vec<LayoutEntry>,
    pub closures: Vec<ClosureEntry>,
}

/// Final post-instrumentation parameters supplied when finalizing a [`RewindMapDraft`].
pub struct FinalizeParams {
    pub profile: MapProfile,
    pub policy: MapPolicy,
    pub interval: u32,
    pub total_functions: u32,
    pub imported_functions: u32,
    pub fatal_fidx: Option<u32>,
    pub raw_wait_fidxs: Option<[u32; 2]>,
    pub start_fidx: Option<u32>,
    pub start_wrapper_fidx: Option<u32>,
    pub countdown_global: Option<u32>,
    pub wait_wrappers: Option<[u32; 2]>,
    pub funcs_table_idx: u32,
}

impl RewindMapDraft {
    /// Shifts every function index in the draft through `shift` and produces the final
    /// [`RewindMap`].
    pub fn finalize(&self, params: FinalizeParams, shift: impl Fn(u32) -> u32) -> RewindMap {
        let accessors = core::array::from_fn(|index| {
            let group = &self.accessors[index];
            TypeAccessors {
                get_fidx: group.get_fidx.map(&shift),
                get_hi_fidx: group.get_hi_fidx.map(&shift),
                get_globals: group.get_globals.clone(),
                set_fidx: group.set_fidx.map(&shift),
                set_globals: group.set_globals.clone(),
            }
        });
        let layouts = self
            .layouts
            .iter()
            .map(|entry| LayoutEntry {
                save_fidx: shift(entry.save_fidx),
                restore_fidx: shift(entry.restore_fidx),
                record_bytes: entry.record_bytes,
                types: entry.types.clone(),
            })
            .collect();
        let closures = self
            .closures
            .iter()
            .map(|entry| ClosureEntry {
                final_func_idx: shift(entry.final_func_idx),
                kind: match entry.kind {
                    ClosureKind::Untouched => ClosureKind::Untouched,
                    ClosureKind::Lazy => ClosureKind::Lazy,
                    ClosureKind::Eager { copy_fidx } => ClosureKind::Eager {
                        copy_fidx: shift(copy_fidx),
                    },
                },
                compact: entry.compact,
                all_live: entry.all_live,
                orig_local_count: entry.orig_local_count,
                site_count: entry.site_count,
                site_layouts: entry.site_layouts.clone(),
            })
            .collect();
        RewindMap {
            abi_revision: abi::ABI_REVISION,
            profile: params.profile,
            policy: params.policy,
            interval: params.interval,
            total_functions: params.total_functions,
            imported_functions: params.imported_functions,
            fatal_fidx: params.fatal_fidx,
            raw_wait_fidxs: params.raw_wait_fidxs,
            start_fidx: params.start_fidx,
            start_wrapper_fidx: params.start_wrapper_fidx,
            mode_global: self.mode_global,
            top_global: self.top_global,
            chunk_global: self.chunk_global,
            limit_global: self.limit_global,
            started_global: self.started_global,
            arena_global: self.arena_global,
            abi_global: self.abi_global,
            countdown_global: params.countdown_global,
            globals_payload_bytes: self.globals_payload_bytes,
            saved_globals: self.saved_globals.clone(),
            accessors,
            leaf_fidx: shift(self.leaf_fidx),
            root_wrapper_fidx: shift(self.root_wrapper_fidx),
            rewind_fidx: shift(self.rewind_fidx),
            grow_fidx: shift(self.grow_fidx),
            pop_chunk_fidx: shift(self.pop_chunk_fidx),
            record_helpers: self.record_helpers.map(|[p, q]| [shift(p), shift(q)]),
            thread_roots: self.thread_roots.map(|[t, r]| [shift(t), shift(r)]),
            wait_wrappers: params.wait_wrappers,
            copies_table_idx: self.copies_table_idx,
            funcs_table_idx: params.funcs_table_idx,
            guest_tables: self.guest_tables.clone(),
            tag_count: self.tag_count,
            layouts,
            closures,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RewindMapError {
    pub message: String,
}

impl RewindMapError {
    fn new(message: impl Into<String>) -> Self {
        RewindMapError {
            message: message.into(),
        }
    }
}

impl core::fmt::Display for RewindMapError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        write!(f, "invalid {}: {}", abi::REWIND_MAP_SECTION, self.message)
    }
}

impl From<wasmparser::BinaryReaderError> for RewindMapError {
    fn from(error: wasmparser::BinaryReaderError) -> Self {
        RewindMapError::new(format!(
            "{} at offset {:#x}",
            error.message(),
            error.offset()
        ))
    }
}

/// Computes sorted, deduplicated non-hole contiguous runs in `0..total` around `holes`.
pub fn non_hole_runs(total: u32, holes: &[u32]) -> Vec<core::ops::Range<u32>> {
    let mut sorted = Vec::from(holes);
    sorted.sort_unstable();
    sorted.dedup();
    let mut runs = Vec::new();
    let mut cursor = 0u32;
    for hole in sorted {
        if hole >= total {
            break;
        }
        if hole > cursor {
            runs.push(cursor..hole);
        }
        cursor = hole + 1;
    }
    if cursor < total {
        runs.push(cursor..total);
    }
    runs
}

impl RewindMap {
    /// ABI 2 already records the saved globals, in increasing order. Only an
    /// opted-in image saves generated globals, directly after the ABI global.
    pub fn capture_globals(&self) -> Option<[u32; 2]> {
        let [.., (need, ValType::I32), (frames, ValType::I32)] = self.saved_globals.as_slice()
        else {
            return None;
        };
        if self.abi_global.checked_add(1) != Some(*need) || need.checked_add(1) != Some(*frames) {
            return None;
        }
        Some([*need, *frames])
    }

    pub(crate) fn tracking(&self) -> Option<Pair> {
        self.capture_globals()
            .map(|[need, frames]| Pair { need, frames })
    }

    /// Sorted, deduplicated indices intentionally left `ref.null func` in `__wafflify_funcs`.
    pub fn func_holes(&self) -> Vec<u32> {
        let mut holes = Vec::new();
        if let Some(fatal) = self.fatal_fidx {
            holes.push(fatal);
        }
        if let Some([w32, w64]) = self.raw_wait_fidxs {
            holes.push(w32);
            holes.push(w64);
        }
        if let Some(start) = self.start_fidx {
            holes.push(start);
        }
        if let Some(wrapper) = self.start_wrapper_fidx {
            holes.push(wrapper);
        }
        holes.sort_unstable();
        holes.dedup();
        holes
    }

    /// Extracts and decodes the single `wafflify.rewind_map` custom section from a Wasm module.
    pub fn extract(wasm: &[u8]) -> Result<RewindMap, RewindMapError> {
        let mut found: Option<&[u8]> = None;
        for payload in Parser::new(0).parse_all(wasm) {
            let Payload::CustomSection(reader) = payload? else {
                continue;
            };
            if reader.name() != abi::REWIND_MAP_SECTION {
                continue;
            }
            if found.is_some() {
                return Err(RewindMapError::new("duplicate rewind_map custom section"));
            }
            found = Some(reader.data());
        }
        let data = found.ok_or_else(|| RewindMapError::new("missing rewind_map custom section"))?;
        RewindMap::decode(data)
    }

    /// Encodes the rewind map into its canonical binary representation.
    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::new();
        self.encode_header(&mut out);
        self.encode_globals(&mut out);
        self.encode_functions(&mut out);
        self.encode_tables_and_layouts(&mut out);
        out
    }

    fn encode_header(&self, out: &mut Vec<u8>) {
        self.abi_revision.encode(out);
        out.push(self.profile as u8);
        out.push(self.policy as u8);
        self.interval.encode(out);
        self.total_functions.encode(out);
        self.imported_functions.encode(out);
        let hole_flags = (u8::from(self.fatal_fidx.is_some()) * HOLE_FATAL)
            | (u8::from(self.raw_wait_fidxs.is_some()) * HOLE_RAW_WAITS)
            | (u8::from(self.start_fidx.is_some()) * HOLE_START)
            | (u8::from(self.start_wrapper_fidx.is_some()) * HOLE_START_WRAPPER);
        out.push(hole_flags);
        if let Some(fatal) = self.fatal_fidx {
            fatal.encode(out);
        }
        encode_opt_pair(out, self.raw_wait_fidxs);
        if let Some(start) = self.start_fidx {
            start.encode(out);
        }
        if let Some(wrapper) = self.start_wrapper_fidx {
            wrapper.encode(out);
        }
    }

    fn encode_globals(&self, out: &mut Vec<u8>) {
        for global in [
            self.mode_global,
            self.top_global,
            self.chunk_global,
            self.limit_global,
            self.started_global,
            self.arena_global,
            self.abi_global,
        ] {
            global.encode(out);
        }
        encode_opt_u32(out, self.countdown_global);
        self.globals_payload_bytes.encode(out);
        (self.saved_globals.len() as u32).encode(out);
        for &(index, ty) in &self.saved_globals {
            index.encode(out);
            out.push(encode_numeric_val_type(ty));
        }
        for (slot, group) in self.accessors.iter().enumerate() {
            encode_accessor_group(out, group, slot == NumericType::V128 as usize);
        }
    }

    fn encode_functions(&self, out: &mut Vec<u8>) {
        for fidx in [
            self.leaf_fidx,
            self.root_wrapper_fidx,
            self.rewind_fidx,
            self.grow_fidx,
            self.pop_chunk_fidx,
        ] {
            fidx.encode(out);
        }
        let opt_flags = (u8::from(self.record_helpers.is_some()) * OPT_RECORD_HELPERS)
            | (u8::from(self.thread_roots.is_some()) * OPT_THREAD_ROOT)
            | (u8::from(self.wait_wrappers.is_some()) * OPT_WAIT_WRAPPERS);
        out.push(opt_flags);
        encode_opt_pair(out, self.record_helpers);
        encode_opt_pair(out, self.thread_roots);
        encode_opt_pair(out, self.wait_wrappers);
    }

    fn encode_tables_and_layouts(&self, out: &mut Vec<u8>) {
        self.copies_table_idx.encode(out);
        self.funcs_table_idx.encode(out);
        (self.guest_tables.len() as u32).encode(out);
        for table in &self.guest_tables {
            table.table_idx.encode(out);
            table.minimum.encode(out);
            encode_opt_u32(out, table.maximum);
        }
        self.tag_count.encode(out);
        (self.layouts.len() as u32).encode(out);
        for layout in &self.layouts {
            layout.save_fidx.encode(out);
            layout.restore_fidx.encode(out);
            layout.record_bytes.encode(out);
            (layout.types.len() as u32).encode(out);
            for &ty in &layout.types {
                out.push(encode_numeric_val_type(ty));
            }
        }
        (self.closures.len() as u32).encode(out);
        for entry in &self.closures {
            encode_closure_entry(out, entry);
        }
    }

    /// Strictly decodes and validates a `wafflify.rewind_map` payload.
    pub fn decode(bytes: &[u8]) -> Result<RewindMap, RewindMapError> {
        let mut reader = BinaryReader::new(bytes, 0);
        let abi_revision = reader.read_var_u32()?;
        if abi_revision != abi::ABI_REVISION {
            return Err(RewindMapError::new(format!(
                "unsupported ABI revision {abi_revision}, expected {}",
                abi::ABI_REVISION
            )));
        }
        let profile = MapProfile::from_byte(reader.read_u8()?)?;
        let policy = MapPolicy::from_byte(reader.read_u8()?)?;
        let interval = reader.read_var_u32()?;
        validate_interrupt_header(profile, policy, interval)?;
        let total_functions = reader.read_var_u32()?;
        let imported_functions = reader.read_var_u32()?;
        if imported_functions > total_functions {
            return Err(RewindMapError::new(
                "imported_functions exceeds total_functions",
            ));
        }

        let hole_flags = reader.read_u8()?;
        if hole_flags & !HOLE_FLAGS_MASK != 0 {
            return Err(RewindMapError::new("unknown hole flags"));
        }
        let fatal_fidx = read_opt_fidx(&mut reader, hole_flags & HOLE_FATAL != 0, total_functions)?;
        let raw_wait_fidxs = if hole_flags & HOLE_RAW_WAITS != 0 {
            Some([
                read_fidx(&mut reader, total_functions)?,
                read_fidx(&mut reader, total_functions)?,
            ])
        } else {
            None
        };
        let start_fidx = read_opt_fidx(&mut reader, hole_flags & HOLE_START != 0, total_functions)?;
        let start_wrapper_fidx = read_opt_fidx(
            &mut reader,
            hole_flags & HOLE_START_WRAPPER != 0,
            total_functions,
        )?;
        validate_holes(profile, fatal_fidx, raw_wait_fidxs)?;

        let mode_global = reader.read_var_u32()?;
        let top_global = reader.read_var_u32()?;
        let chunk_global = reader.read_var_u32()?;
        let limit_global = reader.read_var_u32()?;
        let started_global = reader.read_var_u32()?;
        let arena_global = reader.read_var_u32()?;
        let abi_global = reader.read_var_u32()?;
        let has_countdown = read_bool_byte(&mut reader)?;
        if has_countdown != (profile != MapProfile::Uninstrumented) {
            return Err(RewindMapError::new(
                "countdown presence disagrees with profile",
            ));
        }
        let countdown_global = has_countdown.then(|| reader.read_var_u32()).transpose()?;

        let globals_payload_bytes = reader.read_var_u32()?;
        let saved_globals = decode_saved_globals(&mut reader, globals_payload_bytes)?;
        let accessors = decode_accessors(&mut reader, total_functions)?;

        let leaf_fidx = read_fidx(&mut reader, total_functions)?;
        let root_wrapper_fidx = read_fidx(&mut reader, total_functions)?;
        let rewind_fidx = read_fidx(&mut reader, total_functions)?;
        let grow_fidx = read_fidx(&mut reader, total_functions)?;
        let pop_chunk_fidx = read_fidx(&mut reader, total_functions)?;

        let opt_flags = reader.read_u8()?;
        if opt_flags & !OPT_FLAGS_MASK != 0 {
            return Err(RewindMapError::new("unknown optional function flags"));
        }
        let record_helpers = read_opt_pair(
            &mut reader,
            opt_flags & OPT_RECORD_HELPERS != 0,
            total_functions,
        )?;
        let thread_roots = read_opt_pair(
            &mut reader,
            opt_flags & OPT_THREAD_ROOT != 0,
            total_functions,
        )?;
        let wait_wrappers = read_opt_pair(
            &mut reader,
            opt_flags & OPT_WAIT_WRAPPERS != 0,
            total_functions,
        )?;
        if wait_wrappers.is_some() != (profile == MapProfile::Supervised) {
            return Err(RewindMapError::new(
                "wait_wrappers presence disagrees with profile",
            ));
        }

        let copies_table_idx = reader.read_var_u32()?;
        let funcs_table_idx = reader.read_var_u32()?;
        if copies_table_idx == funcs_table_idx {
            return Err(RewindMapError::new(
                "copies and funcs table indices collide",
            ));
        }
        let guest_tables = decode_guest_tables(&mut reader, copies_table_idx, funcs_table_idx)?;
        let tag_count = reader.read_var_u32()?;
        let layouts = decode_layouts(&mut reader, total_functions)?;
        let closures = decode_closures(&mut reader, total_functions, layouts.len() as u32)?;

        if !reader.eof() {
            return Err(RewindMapError::new("trailing bytes in rewind_map"));
        }

        Ok(RewindMap {
            abi_revision,
            profile,
            policy,
            interval,
            total_functions,
            imported_functions,
            fatal_fidx,
            raw_wait_fidxs,
            start_fidx,
            start_wrapper_fidx,
            mode_global,
            top_global,
            chunk_global,
            limit_global,
            started_global,
            arena_global,
            abi_global,
            countdown_global,
            globals_payload_bytes,
            saved_globals,
            accessors,
            leaf_fidx,
            root_wrapper_fidx,
            rewind_fidx,
            grow_fidx,
            pop_chunk_fidx,
            record_helpers,
            thread_roots,
            wait_wrappers,
            copies_table_idx,
            funcs_table_idx,
            guest_tables,
            tag_count,
            layouts,
            closures,
        })
    }

    /// Validates this map's global indices, export bindings, tables, and tags against the actual
    /// scanned `main` module declarations.
    pub fn validate_bindings(&self, bindings: &ModuleBindings<'_>) -> Result<(), RewindMapError> {
        self.validate_global_bindings(bindings.globals)?;
        self.validate_export_bindings(bindings)?;
        self.validate_table_and_tag_bindings(bindings)?;
        Ok(())
    }

    fn validate_global_bindings(&self, globals: &[GlobalType]) -> Result<(), RewindMapError> {
        let mut pass_globals = [
            (self.mode_global, true, "mode_global"),
            (self.top_global, true, "top_global"),
            (self.chunk_global, true, "chunk_global"),
            (self.limit_global, true, "limit_global"),
            (self.started_global, true, "started_global"),
            (self.arena_global, true, "arena_global"),
            (self.abi_global, false, "abi_global"),
        ]
        .to_vec();
        if let Some([need, frames]) = self.capture_globals() {
            if let Some(countdown) = self.countdown_global
                && frames.checked_add(1) != Some(countdown)
            {
                return Err(RewindMapError::new(
                    "invalid countdown after capture counters",
                ));
            }
            let access = &self.accessors[NumericType::I32 as usize];
            if !access.get_globals.ends_with(&[need, frames])
                || !access.set_globals.ends_with(&[need, frames])
            {
                return Err(RewindMapError::new("missing capture counter accessors"));
            }
            pass_globals.push((need, true, "capture_need"));
            pass_globals.push((frames, true, "capture_frames"));
        }
        if let Some(countdown) = self.countdown_global {
            pass_globals.push((countdown, true, "countdown_global"));
        }
        for (i, &(idx, mutable, label)) in pass_globals.iter().enumerate() {
            require_global(globals, idx, ValType::I32, Some(mutable), label)?;
            if pass_globals[..i].iter().any(|&(prev, _, _)| prev == idx) {
                return Err(RewindMapError::new(format!(
                    "duplicate {label} index {idx}"
                )));
            }
        }
        for &(idx, ty) in &self.saved_globals {
            require_global(globals, idx, ty, Some(true), "saved_global")?;
        }
        for kind in NumericType::ALL {
            let group = &self.accessors[kind as usize];
            let expected = kind.val_type();
            for &idx in &group.get_globals {
                require_global(globals, idx, expected, None, "accessor get_global")?;
            }
            for &idx in &group.set_globals {
                require_global(globals, idx, expected, Some(true), "accessor set_global")?;
            }
        }
        Ok(())
    }

    fn validate_export_bindings(
        &self,
        bindings: &ModuleBindings<'_>,
    ) -> Result<(), RewindMapError> {
        require_export(
            bindings.exports,
            abi::ROOT_EXPORT,
            ExternalKind::Func,
            self.root_wrapper_fidx,
        )?;
        require_export(
            bindings.exports,
            abi::REWIND_EXPORT,
            ExternalKind::Func,
            self.rewind_fidx,
        )?;
        if let Some([thread_start, thread_rewind]) = self.thread_roots {
            require_export(
                bindings.exports,
                abi::THREAD_ROOT_EXPORT,
                ExternalKind::Func,
                thread_start,
            )?;
            require_export(
                bindings.exports,
                abi::THREAD_REWIND_EXPORT,
                ExternalKind::Func,
                thread_rewind,
            )?;
        } else if bindings.exports.contains_key(abi::THREAD_REWIND_EXPORT) {
            return Err(RewindMapError::new(
                "unexpected thread rewind export without thread_roots",
            ));
        }
        self.validate_sleep_export(bindings)?;
        self.validate_accessor_exports(bindings)?;
        Ok(())
    }

    fn validate_sleep_export(&self, bindings: &ModuleBindings<'_>) -> Result<(), RewindMapError> {
        let name = abi::PREPARE_SLEEP_EXPORT;
        if self.capture_globals().is_none() {
            if bindings.exports.contains_key(name) {
                return Err(RewindMapError::new("unexpected sleep preflight"));
            }
            return Ok(());
        }
        // Instrumentation appends only the optional wait and start wrappers.
        let wrappers = self.wait_wrappers.map_or(0, |waits| waits.len() as u32)
            + u32::from(self.start_wrapper_fidx.is_some());
        let index = self
            .total_functions
            .checked_sub(wrappers + 1)
            .ok_or_else(|| RewindMapError::new("missing sleep preflight index"))?;
        require_export(bindings.exports, name, ExternalKind::Func, index)?;
        require_func_sig(
            bindings.func_sigs,
            index,
            &[ValType::I32; 3],
            &[ValType::I32],
            name,
        )
    }

    fn validate_accessor_exports(
        &self,
        bindings: &ModuleBindings<'_>,
    ) -> Result<(), RewindMapError> {
        for kind in NumericType::ALL {
            let group = &self.accessors[kind as usize];
            if !group.get_globals.is_empty() {
                validate_getter_export(bindings, kind, group)?;
            }
            if !group.set_globals.is_empty() {
                validate_setter_export(bindings, kind, group)?;
            }
        }
        Ok(())
    }

    fn validate_table_and_tag_bindings(
        &self,
        bindings: &ModuleBindings<'_>,
    ) -> Result<(), RewindMapError> {
        require_table(
            bindings,
            abi::COPIES_TABLE_EXPORT,
            self.copies_table_idx,
            self.closures.len() as u32,
            Some(self.closures.len() as u32),
        )?;
        require_table(
            bindings,
            abi::FUNCS_TABLE_EXPORT,
            self.funcs_table_idx,
            self.total_functions,
            Some(self.total_functions),
        )?;
        for guest in &self.guest_tables {
            let name = format!("{}{}", abi::GUEST_TABLE_EXPORT_PREFIX, guest.table_idx);
            require_table(
                bindings,
                &name,
                guest.table_idx,
                guest.minimum,
                guest.maximum,
            )?;
        }
        for index in 0..self.tag_count {
            let name = format!("{}{index}", abi::TAG_EXPORT_PREFIX);
            require_export(bindings.exports, &name, ExternalKind::Tag, index)?;
        }
        Ok(())
    }
}

/// Scanned declarations from `main.wasm` verified against a decoded [`RewindMap`].
pub struct ModuleBindings<'a> {
    pub globals: &'a [GlobalType],
    pub tables: &'a [TableType],
    pub func_sigs: &'a [(Vec<ValType>, Vec<ValType>)],
    pub exports: &'a BTreeMap<&'a str, (ExternalKind, u32)>,
}

fn require_global(
    globals: &[GlobalType],
    index: u32,
    expected_ty: ValType,
    expected_mut: Option<bool>,
    label: &str,
) -> Result<(), RewindMapError> {
    let Some(global) = globals.get(index as usize) else {
        return Err(RewindMapError::new(format!(
            "{label} index {index} out of range (total globals: {})",
            globals.len()
        )));
    };
    if global.content_type != expected_ty {
        return Err(RewindMapError::new(format!(
            "{label} {index} type {:?} disagrees with expected {:?}",
            global.content_type, expected_ty
        )));
    }
    if let Some(mutable) = expected_mut
        && global.mutable != mutable
    {
        return Err(RewindMapError::new(format!(
            "{label} {index} mutability {} disagrees with expected {mutable}",
            global.mutable
        )));
    }
    Ok(())
}

fn require_export(
    exports: &BTreeMap<&str, (ExternalKind, u32)>,
    name: &str,
    expected_kind: ExternalKind,
    expected_index: u32,
) -> Result<(), RewindMapError> {
    let Some(&(kind, index)) = exports.get(name) else {
        return Err(RewindMapError::new(format!("missing export `{name}`")));
    };
    if kind != expected_kind || index != expected_index {
        return Err(RewindMapError::new(format!(
            "export `{name}` binding ({kind:?}, {index}) disagrees with ({expected_kind:?}, {expected_index})"
        )));
    }
    Ok(())
}

fn require_func_sig(
    func_sigs: &[(Vec<ValType>, Vec<ValType>)],
    fidx: u32,
    params: &[ValType],
    results: &[ValType],
    name: &str,
) -> Result<(), RewindMapError> {
    let Some((got_params, got_results)) = func_sigs.get(fidx as usize) else {
        return Err(RewindMapError::new(format!(
            "export `{name}` function {fidx} out of range"
        )));
    };
    if got_params.as_slice() != params || got_results.as_slice() != results {
        return Err(RewindMapError::new(format!(
            "export `{name}` signature disagrees with rewind_map"
        )));
    }
    Ok(())
}

fn validate_getter_export(
    bindings: &ModuleBindings<'_>,
    kind: NumericType,
    group: &TypeAccessors,
) -> Result<(), RewindMapError> {
    let fidx = group
        .get_fidx
        .ok_or_else(|| RewindMapError::new("missing accessor getter index"))?;
    if kind == NumericType::V128 {
        let hi_fidx = group
            .get_hi_fidx
            .ok_or_else(|| RewindMapError::new("missing v128 hi getter index"))?;
        require_export(
            bindings.exports,
            abi::GET_V128_LO_EXPORT,
            ExternalKind::Func,
            fidx,
        )?;
        require_func_sig(
            bindings.func_sigs,
            fidx,
            &[ValType::I32],
            &[ValType::I64],
            abi::GET_V128_LO_EXPORT,
        )?;
        require_export(
            bindings.exports,
            abi::GET_V128_HI_EXPORT,
            ExternalKind::Func,
            hi_fidx,
        )?;
        require_func_sig(
            bindings.func_sigs,
            hi_fidx,
            &[ValType::I32],
            &[ValType::I64],
            abi::GET_V128_HI_EXPORT,
        )?;
        return Ok(());
    }
    let name = kind.get_export_name();
    require_export(bindings.exports, name, ExternalKind::Func, fidx)?;
    require_func_sig(
        bindings.func_sigs,
        fidx,
        &[ValType::I32],
        &[kind.val_type()],
        name,
    )
}

fn validate_setter_export(
    bindings: &ModuleBindings<'_>,
    kind: NumericType,
    group: &TypeAccessors,
) -> Result<(), RewindMapError> {
    let fidx = group
        .set_fidx
        .ok_or_else(|| RewindMapError::new("missing accessor setter index"))?;
    if kind == NumericType::V128 {
        require_export(
            bindings.exports,
            abi::SET_V128_EXPORT,
            ExternalKind::Func,
            fidx,
        )?;
        return require_func_sig(
            bindings.func_sigs,
            fidx,
            &[ValType::I32, ValType::I64, ValType::I64],
            &[],
            abi::SET_V128_EXPORT,
        );
    }
    let name = kind.set_export_name();
    require_export(bindings.exports, name, ExternalKind::Func, fidx)?;
    require_func_sig(
        bindings.func_sigs,
        fidx,
        &[kind.val_type(), ValType::I32],
        &[],
        name,
    )
}

fn require_table(
    bindings: &ModuleBindings<'_>,
    name: &str,
    table_idx: u32,
    minimum: u32,
    maximum: Option<u32>,
) -> Result<(), RewindMapError> {
    require_export(bindings.exports, name, ExternalKind::Table, table_idx)?;
    let Some(table) = bindings.tables.get(table_idx as usize) else {
        return Err(RewindMapError::new(format!(
            "table `{name}` index {table_idx} out of range"
        )));
    };
    if table.initial != u64::from(minimum) || table.maximum != maximum.map(u64::from) {
        return Err(RewindMapError::new(format!(
            "table `{name}` limits ({}, {:?}) disagree with rewind_map ({minimum}, {maximum:?})",
            table.initial, table.maximum
        )));
    }
    Ok(())
}

fn encode_opt_u32(out: &mut Vec<u8>, value: Option<u32>) {
    match value {
        Some(v) => {
            out.push(1);
            v.encode(out);
        }
        None => out.push(0),
    }
}

fn encode_opt_pair(out: &mut Vec<u8>, pair: Option<[u32; 2]>) {
    if let Some([first, second]) = pair {
        first.encode(out);
        second.encode(out);
    }
}

fn encode_numeric_val_type(ty: ValType) -> u8 {
    match ty {
        ValType::I32 => VAL_I32,
        ValType::I64 => VAL_I64,
        ValType::F32 => VAL_F32,
        ValType::F64 => VAL_F64,
        ValType::V128 => VAL_V128,
        ValType::Ref(_) => unreachable!("non-numeric type cannot appear in rewind_map"),
    }
}

fn decode_numeric_val_type(byte: u8) -> Result<ValType, RewindMapError> {
    match byte {
        VAL_I32 => Ok(ValType::I32),
        VAL_I64 => Ok(ValType::I64),
        VAL_F32 => Ok(ValType::F32),
        VAL_F64 => Ok(ValType::F64),
        VAL_V128 => Ok(ValType::V128),
        _ => Err(RewindMapError::new(format!(
            "invalid numeric value type byte {byte:#x}"
        ))),
    }
}

fn encode_accessor_group(out: &mut Vec<u8>, group: &TypeAccessors, is_v128: bool) {
    (group.get_globals.len() as u32).encode(out);
    if !group.get_globals.is_empty() {
        group.get_fidx.expect("get_fidx present").encode(out);
        if is_v128 {
            group.get_hi_fidx.expect("get_hi_fidx present").encode(out);
        }
        for &global in &group.get_globals {
            global.encode(out);
        }
    }
    (group.set_globals.len() as u32).encode(out);
    if !group.set_globals.is_empty() {
        group.set_fidx.expect("set_fidx present").encode(out);
        for &global in &group.set_globals {
            global.encode(out);
        }
    }
}

fn encode_closure_entry(out: &mut Vec<u8>, entry: &ClosureEntry) {
    entry.final_func_idx.encode(out);
    let mut flags = 0u8;
    match entry.kind {
        ClosureKind::Untouched => {}
        ClosureKind::Lazy => flags |= CLOSURE_LAZY,
        ClosureKind::Eager { .. } => flags |= CLOSURE_EAGER,
    }
    if entry.compact {
        flags |= CLOSURE_COMPACT;
    }
    if entry.all_live {
        flags |= CLOSURE_ALL_LIVE;
    }
    out.push(flags);
    entry.orig_local_count.encode(out);
    entry.site_count.encode(out);
    if let ClosureKind::Eager { copy_fidx } = entry.kind {
        copy_fidx.encode(out);
    }
    for &layout_id in &entry.site_layouts {
        layout_id.encode(out);
    }
}

fn validate_interrupt_header(
    profile: MapProfile,
    policy: MapPolicy,
    interval: u32,
) -> Result<(), RewindMapError> {
    if profile == MapProfile::Uninstrumented {
        if policy != MapPolicy::Countdown || interval != 0 {
            return Err(RewindMapError::new(
                "uninstrumented profile must carry policy=0 and interval=0",
            ));
        }
        return Ok(());
    }
    if interval == 0 || interval > MAX_INTERVAL {
        return Err(RewindMapError::new("interval out of range"));
    }
    Ok(())
}

fn validate_holes(
    profile: MapProfile,
    fatal: Option<u32>,
    raw_waits: Option<[u32; 2]>,
) -> Result<(), RewindMapError> {
    if fatal.is_some() != (profile != MapProfile::Uninstrumented) {
        return Err(RewindMapError::new("fatal hole disagrees with profile"));
    }
    if raw_waits.is_some() != (profile == MapProfile::Supervised) {
        return Err(RewindMapError::new("raw wait holes disagree with profile"));
    }
    Ok(())
}

fn read_bool_byte(reader: &mut BinaryReader<'_>) -> Result<bool, RewindMapError> {
    match reader.read_u8()? {
        0 => Ok(false),
        1 => Ok(true),
        other => Err(RewindMapError::new(format!("invalid boolean byte {other}"))),
    }
}

fn read_fidx(reader: &mut BinaryReader<'_>, total: u32) -> Result<u32, RewindMapError> {
    let fidx = reader.read_var_u32()?;
    if fidx >= total {
        return Err(RewindMapError::new(format!(
            "function index {fidx} >= total_functions {total}"
        )));
    }
    Ok(fidx)
}

fn read_opt_fidx(
    reader: &mut BinaryReader<'_>,
    present: bool,
    total: u32,
) -> Result<Option<u32>, RewindMapError> {
    if !present {
        return Ok(None);
    }
    Ok(Some(read_fidx(reader, total)?))
}

fn read_opt_pair(
    reader: &mut BinaryReader<'_>,
    present: bool,
    total: u32,
) -> Result<Option<[u32; 2]>, RewindMapError> {
    if !present {
        return Ok(None);
    }
    Ok(Some([read_fidx(reader, total)?, read_fidx(reader, total)?]))
}

fn decode_saved_globals(
    reader: &mut BinaryReader<'_>,
    expected_payload_bytes: u32,
) -> Result<Vec<(u32, ValType)>, RewindMapError> {
    let count = reader.read_var_u32()?;
    if count > MAX_SAVED_GLOBALS {
        return Err(RewindMapError::new("saved globals count exceeds limit"));
    }
    let mut saved = Vec::with_capacity(count as usize);
    let mut computed = 0u32;
    let mut prev: Option<u32> = None;
    for _ in 0..count {
        let index = reader.read_var_u32()?;
        if prev.is_some_and(|p| index <= p) {
            return Err(RewindMapError::new(
                "saved globals must be strictly increasing",
            ));
        }
        prev = Some(index);
        let ty = decode_numeric_val_type(reader.read_u8()?)?;
        let width = runtime::value_bytes(ty).map_err(|_| RewindMapError::new("unrecordable"))?;
        computed = computed
            .checked_add(width)
            .ok_or_else(|| RewindMapError::new("globals payload overflow"))?;
        saved.push((index, ty));
    }
    if computed != expected_payload_bytes {
        return Err(RewindMapError::new("globals_payload_bytes mismatch"));
    }
    Ok(saved)
}

fn decode_strictly_increasing_u32s(
    reader: &mut BinaryReader<'_>,
    count: u32,
) -> Result<Vec<u32>, RewindMapError> {
    if count > MAX_ACCESSOR_ENTRIES {
        return Err(RewindMapError::new("accessor entry count exceeds limit"));
    }
    let mut out = Vec::with_capacity(count as usize);
    let mut prev: Option<u32> = None;
    for _ in 0..count {
        let value = reader.read_var_u32()?;
        if prev.is_some_and(|p| value <= p) {
            return Err(RewindMapError::new(
                "accessor globals must be strictly increasing",
            ));
        }
        prev = Some(value);
        out.push(value);
    }
    Ok(out)
}

fn decode_accessors(
    reader: &mut BinaryReader<'_>,
    total_functions: u32,
) -> Result<[TypeAccessors; 5], RewindMapError> {
    let mut groups = core::array::from_fn(|_| TypeAccessors::default());
    for (slot, group) in groups.iter_mut().enumerate() {
        let is_v128 = slot == NumericType::V128 as usize;
        let get_count = reader.read_var_u32()?;
        if get_count > 0 {
            group.get_fidx = Some(read_fidx(reader, total_functions)?);
            if is_v128 {
                group.get_hi_fidx = Some(read_fidx(reader, total_functions)?);
            }
            group.get_globals = decode_strictly_increasing_u32s(reader, get_count)?;
        }
        let set_count = reader.read_var_u32()?;
        if set_count > 0 {
            group.set_fidx = Some(read_fidx(reader, total_functions)?);
            group.set_globals = decode_strictly_increasing_u32s(reader, set_count)?;
        }
    }
    Ok(groups)
}

fn decode_guest_tables(
    reader: &mut BinaryReader<'_>,
    copies_table_idx: u32,
    funcs_table_idx: u32,
) -> Result<Vec<GuestTable>, RewindMapError> {
    let count = reader.read_var_u32()?;
    if count > MAX_GUEST_TABLES {
        return Err(RewindMapError::new("guest table count exceeds limit"));
    }
    let mut tables = Vec::with_capacity(count as usize);
    let mut prev: Option<u32> = None;
    for _ in 0..count {
        let table_idx = reader.read_var_u32()?;
        if prev.is_some_and(|p| table_idx <= p) {
            return Err(RewindMapError::new(
                "guest tables must be strictly increasing",
            ));
        }
        if table_idx == copies_table_idx || table_idx == funcs_table_idx {
            return Err(RewindMapError::new(
                "guest table collides with compiler table",
            ));
        }
        prev = Some(table_idx);
        let minimum = reader.read_var_u32()?;
        let has_max = read_bool_byte(reader)?;
        let maximum = if has_max {
            let max = reader.read_var_u32()?;
            if max < minimum {
                return Err(RewindMapError::new("guest table maximum < minimum"));
            }
            Some(max)
        } else {
            None
        };
        tables.push(GuestTable {
            table_idx,
            minimum,
            maximum,
        });
    }
    Ok(tables)
}

fn decode_layouts(
    reader: &mut BinaryReader<'_>,
    total_functions: u32,
) -> Result<Vec<LayoutEntry>, RewindMapError> {
    let count = reader.read_var_u32()?;
    if count > MAX_LAYOUTS {
        return Err(RewindMapError::new("layout count exceeds limit"));
    }
    let mut layouts = Vec::with_capacity(count as usize);
    for _ in 0..count {
        let save_fidx = read_fidx(reader, total_functions)?;
        let restore_fidx = read_fidx(reader, total_functions)?;
        let record_bytes = reader.read_var_u32()?;
        let type_count = reader.read_var_u32()?;
        if type_count > MAX_LAYOUT_VALUES {
            return Err(RewindMapError::new("layout value count exceeds limit"));
        }
        let mut types = Vec::with_capacity(type_count as usize);
        for _ in 0..type_count {
            types.push(decode_numeric_val_type(reader.read_u8()?)?);
        }
        let expected_bytes =
            runtime::record_bytes(&types).map_err(|_| RewindMapError::new("unrecordable"))?;
        if record_bytes != expected_bytes || record_bytes > runtime::MAX_RECORD_BYTES {
            return Err(RewindMapError::new("layout record_bytes mismatch"));
        }
        layouts.push(LayoutEntry {
            save_fidx,
            restore_fidx,
            record_bytes,
            types,
        });
    }
    Ok(layouts)
}

fn decode_closures(
    reader: &mut BinaryReader<'_>,
    total_functions: u32,
    layout_count: u32,
) -> Result<Vec<ClosureEntry>, RewindMapError> {
    let count = reader.read_var_u32()?;
    if count > MAX_CLOSURES {
        return Err(RewindMapError::new("closure count exceeds limit"));
    }
    let mut closures = Vec::with_capacity(count as usize);
    for _ in 0..count {
        let final_func_idx = read_fidx(reader, total_functions)?;
        let flags = reader.read_u8()?;
        if flags & !CLOSURE_FLAGS_MASK != 0 {
            return Err(RewindMapError::new("unknown closure flags"));
        }
        let is_lazy = flags & CLOSURE_LAZY != 0;
        let is_eager = flags & CLOSURE_EAGER != 0;
        if is_lazy && is_eager {
            return Err(RewindMapError::new("closure cannot be both lazy and eager"));
        }
        let compact = flags & CLOSURE_COMPACT != 0;
        let all_live = flags & CLOSURE_ALL_LIVE != 0;
        let orig_local_count = reader.read_var_u32()?;
        let site_count = reader.read_var_u32()?;
        if site_count > MAX_SITES_PER_CLOSURE {
            return Err(RewindMapError::new("site count exceeds limit"));
        }
        let kind = if is_eager {
            if site_count == 0 {
                return Err(RewindMapError::new(
                    "eager closure must have site_count > 0",
                ));
            }
            ClosureKind::Eager {
                copy_fidx: read_fidx(reader, total_functions)?,
            }
        } else if is_lazy {
            if site_count == 0 {
                return Err(RewindMapError::new("lazy closure must have site_count > 0"));
            }
            ClosureKind::Lazy
        } else {
            if site_count != 0 || compact || all_live {
                return Err(RewindMapError::new(
                    "untouched closure must have site_count == 0 and clear flags",
                ));
            }
            ClosureKind::Untouched
        };
        let layout_entries = if site_count == 0 {
            0
        } else if compact {
            1
        } else {
            site_count
        };
        let mut site_layouts = Vec::with_capacity(layout_entries as usize);
        for _ in 0..layout_entries {
            let layout_id = reader.read_var_u32()?;
            if layout_id >= layout_count {
                return Err(RewindMapError::new("site layout_id out of range"));
            }
            site_layouts.push(layout_id);
        }
        closures.push(ClosureEntry {
            final_func_idx,
            kind,
            compact,
            all_live,
            orig_local_count,
            site_count,
            site_layouts,
        });
    }
    Ok(closures)
}
