//! Checked arena snapshot walker for ABI revision 2.
//!
//! Operates strictly on a stable linear-memory snapshot (never live shared memory while peer
//! threads can write). Validates the arena header, globals image trailer, frame records across
//! eager and lazy frames, and chunk link chains with nonwrapping interval checks (including
//! `previous_top == previous_limit` when a record fills a chunk exactly).

use crate::abi::{self, chunk, header, record};
use crate::rewind_map::{ClosureKind, RewindMap};
use alloc::collections::BTreeSet;
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;

/// Upper bound on captured frames walked from a single arena snapshot.
pub const MAX_WALK_FRAMES: usize = 65_536;
/// Upper bound on arena chunks walked from a single arena snapshot.
pub const MAX_WALK_CHUNKS: usize = 4_096;
/// Alignment required for grown arena chunks (Wasm page aligned, at least static arena align).
const CHUNK_ALIGN: u32 = abi::STATIC_ARENA_ALIGN;

/// One frame record observed during an arena walk, in unwind (innermost-first) order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FrameRecord {
    pub ordinal: u32,
    pub site_id: u32,
}

/// Verified result of walking one captured arena snapshot.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ArenaWalk {
    pub generation: u32,
    pub frames: Vec<FrameRecord>,
    /// Sorted, deduplicated lazy closure ordinals present on the captured stack.
    pub lazy_ordinals: Vec<u32>,
    pub chunks_visited: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ArenaWalkError {
    pub message: String,
}

impl ArenaWalkError {
    fn new(message: impl Into<String>) -> Self {
        ArenaWalkError {
            message: message.into(),
        }
    }
}

impl core::fmt::Display for ArenaWalkError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        write!(f, "invalid arena snapshot: {}", self.message)
    }
}

/// Walks a captured arena in `memory` starting at `arena_base` using `map`.
pub fn walk(memory: &[u8], arena_base: u32, map: &RewindMap) -> Result<ArenaWalk, ArenaWalkError> {
    if !arena_base.is_multiple_of(4) {
        return Err(ArenaWalkError::new("arena base is not 4-byte aligned"));
    }
    let header_end = checked_end(arena_base, header::BYTES, memory.len(), "arena header")?;
    let magic = read_u32(memory, arena_base + header::MAGIC)?;
    if magic != abi::ARENA_MAGIC {
        return Err(ArenaWalkError::new(format!(
            "unexpected arena magic {magic:#x}"
        )));
    }
    let revision = read_u32(memory, arena_base + header::ABI_REVISION)?;
    if revision != abi::ABI_REVISION {
        return Err(ArenaWalkError::new(format!(
            "unexpected arena ABI revision {revision}"
        )));
    }
    let generation = read_u32(memory, arena_base + header::GENERATION)?;
    if generation == 0 {
        return Err(ArenaWalkError::new("arena generation is zero"));
    }
    let first_base = read_u32(memory, arena_base + header::FIRST_CHUNK_BASE)?;
    let first_capacity = read_u32(memory, arena_base + header::FIRST_CHUNK_CAPACITY)?;
    let mut top = read_u32(memory, arena_base + header::TOP)?;
    let mut cur_chunk = read_u32(memory, arena_base + header::TOP_CHUNK_BASE)?;

    if first_base != header_end {
        return Err(ArenaWalkError::new(
            "first_chunk_base does not immediately follow arena header",
        ));
    }
    let first_chunk = validate_chunk(memory, first_base, true)?;
    if first_chunk.capacity != first_capacity {
        return Err(ArenaWalkError::new(
            "first chunk capacity disagrees with arena header",
        ));
    }
    if first_chunk.previous_base != 0 || first_chunk.previous_top != 0 {
        return Err(ArenaWalkError::new(
            "first chunk has non-zero previous link",
        ));
    }

    let top_chunk_info = validate_chunk(memory, cur_chunk, cur_chunk == first_base)?;
    if cur_chunk == first_base && top_chunk_info.capacity != first_capacity {
        return Err(ArenaWalkError::new(
            "top chunk capacity disagrees with first chunk",
        ));
    }
    validate_top_in_chunk(top, cur_chunk, top_chunk_info.limit)?;

    let mut visited = BTreeSet::new();
    visited.insert(cur_chunk);

    // Pop the top globals image record first.
    let globals_record = map
        .globals_payload_bytes
        .checked_add(record::TRAILER_BYTES)
        .ok_or_else(|| ArenaWalkError::new("globals record size overflow"))?;
    let used = top - (cur_chunk + chunk::BYTES);
    if used < globals_record {
        return Err(ArenaWalkError::new(
            "top chunk does not contain globals image record",
        ));
    }
    let trailer = top - record::TRAILER_BYTES;
    let payload_field = read_u32(memory, trailer + record::SITE_ID)?;
    let marker = read_u32(memory, trailer + record::FUNCTION_ID)?;
    if marker != record::GLOBALS_IMAGE_MARKER || payload_field != map.globals_payload_bytes {
        return Err(ArenaWalkError::new("invalid globals image trailer"));
    }
    top -= globals_record;
    if top == cur_chunk + chunk::BYTES && cur_chunk != first_base {
        (cur_chunk, top) =
            step_previous_chunk(memory, cur_chunk, first_base, first_capacity, &mut visited)?;
    }

    let mut frames = Vec::new();
    let mut lazy_ordinals = Vec::new();
    while !(cur_chunk == first_base && top == first_base + chunk::BYTES) {
        if frames.len() >= MAX_WALK_FRAMES {
            return Err(ArenaWalkError::new(
                "captured stack exceeds MAX_WALK_FRAMES",
            ));
        }
        let chunk_data_start = cur_chunk + chunk::BYTES;
        if top < chunk_data_start + record::TRAILER_BYTES {
            return Err(ArenaWalkError::new("truncated frame trailer in chunk"));
        }
        let trailer = top - record::TRAILER_BYTES;
        let site_id = read_u32(memory, trailer + record::SITE_ID)?;
        let ordinal = read_u32(memory, trailer + record::FUNCTION_ID)?;
        let closure = map
            .closures
            .get(ordinal as usize)
            .ok_or_else(|| ArenaWalkError::new(format!("frame ordinal {ordinal} out of range")))?;
        let layout_id = closure.layout_for_site(site_id).ok_or_else(|| {
            ArenaWalkError::new(format!(
                "frame site {site_id} out of range for ordinal {ordinal}"
            ))
        })?;
        let layout = map
            .layouts
            .get(layout_id as usize)
            .ok_or_else(|| ArenaWalkError::new("layout_id out of range"))?;
        let available = top - chunk_data_start;
        if available < layout.record_bytes {
            return Err(ArenaWalkError::new(
                "frame record underflows current arena chunk",
            ));
        }
        top -= layout.record_bytes;
        frames.push(FrameRecord { ordinal, site_id });
        if matches!(closure.kind, ClosureKind::Lazy) {
            lazy_ordinals.push(ordinal);
        }
        if top == chunk_data_start {
            if cur_chunk == first_base {
                break;
            }
            (cur_chunk, top) =
                step_previous_chunk(memory, cur_chunk, first_base, first_capacity, &mut visited)?;
        }
    }

    if cur_chunk != first_base || top != first_base + chunk::BYTES {
        return Err(ArenaWalkError::new("non-empty remainder after arena walk"));
    }
    lazy_ordinals.sort_unstable();
    lazy_ordinals.dedup();
    Ok(ArenaWalk {
        generation,
        frames,
        lazy_ordinals,
        chunks_visited: visited.len(),
    })
}

struct ChunkHeader {
    previous_base: u32,
    previous_top: u32,
    capacity: u32,
    limit: u32,
}

fn validate_chunk(memory: &[u8], base: u32, is_first: bool) -> Result<ChunkHeader, ArenaWalkError> {
    if !is_first && !base.is_multiple_of(CHUNK_ALIGN) {
        return Err(ArenaWalkError::new("grown chunk base is not aligned"));
    }
    if !base.is_multiple_of(4) {
        return Err(ArenaWalkError::new("chunk base is not 4-byte aligned"));
    }
    checked_end(base, chunk::BYTES, memory.len(), "chunk header")?;
    let previous_base = read_u32(memory, base + chunk::PREVIOUS_BASE)?;
    let previous_top = read_u32(memory, base + chunk::PREVIOUS_TOP)?;
    let capacity = read_u32(memory, base + chunk::CAPACITY)?;
    if capacity < chunk::BYTES {
        return Err(ArenaWalkError::new("chunk capacity smaller than header"));
    }
    let limit = checked_end(base, capacity, memory.len(), "chunk interval")?;
    Ok(ChunkHeader {
        previous_base,
        previous_top,
        capacity,
        limit,
    })
}

fn validate_top_in_chunk(top: u32, base: u32, limit: u32) -> Result<(), ArenaWalkError> {
    let min_top = base + chunk::BYTES;
    if top < min_top || top > limit {
        return Err(ArenaWalkError::new("chunk top lies outside chunk bounds"));
    }
    Ok(())
}

fn step_previous_chunk(
    memory: &[u8],
    cur_chunk: u32,
    first_base: u32,
    first_capacity: u32,
    visited: &mut BTreeSet<u32>,
) -> Result<(u32, u32), ArenaWalkError> {
    if visited.len() >= MAX_WALK_CHUNKS {
        return Err(ArenaWalkError::new("chunk chain exceeds MAX_WALK_CHUNKS"));
    }
    let prev_base = read_u32(memory, cur_chunk + chunk::PREVIOUS_BASE)?;
    let prev_top = read_u32(memory, cur_chunk + chunk::PREVIOUS_TOP)?;
    if prev_base == 0 {
        return Err(ArenaWalkError::new(
            "non-first chunk has null previous_base",
        ));
    }
    if !visited.insert(prev_base) {
        return Err(ArenaWalkError::new("cycle detected in arena chunk chain"));
    }
    let is_first = prev_base == first_base;
    let prev_header = validate_chunk(memory, prev_base, is_first)?;
    if is_first && prev_header.capacity != first_capacity {
        return Err(ArenaWalkError::new(
            "previous first chunk capacity disagrees with header",
        ));
    }
    // Accept `prev_top == prev_header.limit` when a record filled the previous chunk exactly.
    validate_top_in_chunk(prev_top, prev_base, prev_header.limit)?;
    if !is_first && prev_top == prev_base + chunk::BYTES {
        return Err(ArenaWalkError::new("empty intermediate arena chunk"));
    }
    Ok((prev_base, prev_top))
}

fn checked_end(base: u32, len: u32, memory_len: usize, label: &str) -> Result<u32, ArenaWalkError> {
    let end = base
        .checked_add(len)
        .ok_or_else(|| ArenaWalkError::new(format!("{label} wraps 32-bit address space")))?;
    if end as usize > memory_len {
        return Err(ArenaWalkError::new(format!(
            "{label} exceeds linear memory bounds"
        )));
    }
    Ok(end)
}

fn read_u32(memory: &[u8], offset: u32) -> Result<u32, ArenaWalkError> {
    let start = offset as usize;
    let slice = memory
        .get(start..start + 4)
        .ok_or_else(|| ArenaWalkError::new("read out of linear memory bounds"))?;
    Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}
