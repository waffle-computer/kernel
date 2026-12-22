//! Sleep admission runs in the private instance during sleep_reserve. The
//! participating libc hook leaves the arena untouched until suspend.

use super::{
    ARENA, LEN, MEMORY_GROW_FAILED, PAGE_BYTES, PAGE_SHIFT, chunk_pages, first_capacity, function,
    grown_chunk, header_mismatch, initialize_arena, invalid_arena_extent, memarg,
};
use crate::abi::{self, chunk, header};
use crate::arena::{MAX_WALK_CHUNKS, MAX_WALK_FRAMES};
use alloc::vec::Vec;
use wasm_encoder::{BlockType, Function, Instruction, ValType};

// Negative WASI errno, as in runtime_proc.
const EINVAL: i32 = -28;
const ENOMEM: i32 = -48;

// The first two parameters match the leaf. All scratch state is local to this call.
const MAX_MISSING: u32 = 2;
const ARENA_END: u32 = 3;
const MAGIC: u32 = 4;
const TOTAL: u32 = 5;
const RECORDS: u32 = 6;
const MISSING: u32 = 7;
const BASE: u32 = 8;
const CAPACITY: u32 = 9;
const LIMIT: u32 = 10;
const NEXT: u32 = 11;
const VISITED: u32 = 12;
const OTHER: u32 = 13;
const CHECKS_LEFT: u32 = 14;
const PAGE: u32 = 15;
const LOCALS: u32 = PAGE - MAX_MISSING;

/// Generate `__wafflify_prepare_sleep(arena, len, max_missing_chunks) -> i32`.
/// The counters name globals in the main module. Reserve one more frame of the
/// largest possible size plus the complete globals record, including its trailer.
pub fn prepare_sleep(
    capture_need: u32,
    capture_frames: u32,
    largest_record: u32,
    globals_bytes: u32,
) -> Function {
    let pages = chunk_pages(largest_record);
    let mut code = Vec::new();
    validate_arena(&mut code);
    let extra = largest_record + globals_bytes;
    // The walker counts the leaf but excludes the globals image. This stricter
    // frame bound also rejects saturation and overflow of capture_frames + 2.
    code.extend([
        Instruction::GlobalGet(capture_need),
        Instruction::I32Const((u32::MAX - extra) as i32),
        Instruction::I32GtU,
        Instruction::GlobalGet(capture_frames),
        Instruction::I32Const(MAX_WALK_FRAMES as i32),
        Instruction::I32GeU,
        Instruction::I32Or,
    ]);
    return_if(&mut code, ENOMEM);
    validate_header(&mut code);
    code.extend([
        Instruction::GlobalGet(capture_need),
        Instruction::I32Const(extra as i32),
        Instruction::I32Add,
        Instruction::LocalTee(TOTAL),
        Instruction::LocalGet(LEN),
        Instruction::I32Const((header::BYTES + chunk::BYTES) as i32),
        Instruction::I32Sub,
        Instruction::I32LeU,
    ]);
    return_if(&mut code, 0);
    required_spares(&mut code, capture_frames, largest_record, pages);
    count_spares(&mut code, pages);
    reserve_missing(&mut code, pages);
    function(LOCALS, code)
}

fn return_if(code: &mut Vec<Instruction<'static>>, result: i32) {
    code.extend([
        Instruction::If(BlockType::Empty),
        Instruction::I32Const(result),
        Instruction::Return,
        Instruction::End,
    ]);
}

// Check the page of the last included byte. The byte size of a full memory
// would wrap in i32, whereas memory.size itself always fits.
fn outside_memory(code: &mut Vec<Instruction<'static>>) {
    code.extend([
        Instruction::I32Const(1),
        Instruction::I32Sub,
        Instruction::I32Const(PAGE_SHIFT as i32),
        Instruction::I32ShrU,
        Instruction::MemorySize(0),
        Instruction::I32GeU,
    ]);
}

fn validate_arena(code: &mut Vec<Instruction<'static>>) {
    invalid_arena_extent(code);
    code.extend([
        Instruction::LocalGet(ARENA),
        Instruction::I32Const((abi::STATIC_ARENA_ALIGN - 1) as i32),
        Instruction::I32And,
        Instruction::I32Or,
        Instruction::LocalGet(ARENA),
        Instruction::LocalGet(LEN),
        Instruction::I32Add,
        Instruction::LocalTee(ARENA_END),
    ]);
    outside_memory(code);
    code.push(Instruction::I32Or);
    return_if(code, EINVAL);
}

fn validate_header(code: &mut Vec<Instruction<'static>>) {
    code.extend([
        Instruction::LocalGet(ARENA),
        Instruction::I32Load(memarg(header::MAGIC)),
        Instruction::LocalTee(MAGIC),
        Instruction::If(BlockType::Empty),
    ]);
    header_mismatch(code);
    // A rewind also needs an intact first chunk and a nonzero next generation.
    code.extend([
        Instruction::LocalGet(ARENA),
        Instruction::I32Load(memarg(header::BYTES + chunk::CAPACITY)),
    ]);
    code.extend(first_capacity());
    code.extend([
        Instruction::I32Ne,
        Instruction::I32Or,
        Instruction::LocalGet(ARENA),
        Instruction::I32Load(memarg(header::BYTES + chunk::PREVIOUS_BASE)),
        Instruction::I32Or,
        Instruction::LocalGet(ARENA),
        Instruction::I32Load(memarg(header::BYTES + chunk::PREVIOUS_TOP)),
        Instruction::I32Or,
        Instruction::LocalGet(ARENA),
        Instruction::I32Load(memarg(header::GENERATION)),
        Instruction::I32Const(u32::MAX as i32),
        Instruction::I32Eq,
        Instruction::I32Or,
    ]);
    return_if(code, EINVAL);
    code.extend([
        Instruction::LocalGet(ARENA),
        Instruction::I32Load(memarg(header::SPARE_HEAD)),
        Instruction::LocalSet(BASE),
        Instruction::End,
    ]);
}

fn required_spares(
    code: &mut Vec<Instruction<'static>>,
    capture_frames: u32,
    largest_record: u32,
    pages: u32,
) {
    // Allow both a header and the 4 GiB trim on every spare. Each spare we
    // leave behind has fewer than largest_record bytes free. Ignore any bytes
    // the first chunk absorbed, since even the first record might not fit.
    let usable = pages * PAGE_BYTES - 2 * chunk::BYTES;
    let min_fill = usable - largest_record + 1;
    code.extend([
        Instruction::GlobalGet(capture_frames),
        Instruction::I32Const(2),
        Instruction::I32Add,
        Instruction::LocalSet(RECORDS),
        Instruction::LocalGet(TOTAL),
        Instruction::I32Const(usable as i32),
        Instruction::I32LeU,
        Instruction::If(BlockType::Result(ValType::I32)),
        Instruction::I32Const(1),
        Instruction::Else,
        // 1 + ceil((total - usable) / min_fill), without rounding overflow.
        Instruction::LocalGet(TOTAL),
        Instruction::I32Const((usable + 1) as i32),
        Instruction::I32Sub,
        Instruction::I32Const(min_fill as i32),
        Instruction::I32DivU,
        Instruction::I32Const(2),
        Instruction::I32Add,
        Instruction::End,
        Instruction::LocalTee(MISSING),
        Instruction::LocalGet(RECORDS),
        Instruction::LocalGet(MISSING),
        Instruction::LocalGet(RECORDS),
        Instruction::I32LtU,
        Instruction::Select,
        Instruction::LocalTee(MISSING),
        // Bound both the read-only walk and the eventual captured chain,
        // which includes the static chunk.
        Instruction::I32Const(MAX_WALK_CHUNKS as i32),
        Instruction::I32GeU,
    ]);
    return_if(code, ENOMEM);
}

fn validate_spare(code: &mut Vec<Instruction<'static>>, pages: u32) {
    // A nonzero, aligned base on a mapped page has room for the whole header.
    const _: () = assert!(abi::STATIC_ARENA_ALIGN >= chunk::BYTES);
    const _: () = assert!(PAGE_BYTES.is_multiple_of(abi::STATIC_ARENA_ALIGN));
    code.extend([
        Instruction::LocalGet(BASE),
        Instruction::I32Const((abi::STATIC_ARENA_ALIGN - 1) as i32),
        Instruction::I32And,
        Instruction::LocalGet(BASE),
        Instruction::I32Const(PAGE_SHIFT as i32),
        Instruction::I32ShrU,
        Instruction::MemorySize(0),
        Instruction::I32GeU,
        Instruction::I32Or,
    ]);
    return_if(code, EINVAL);
    code.extend([
        Instruction::LocalGet(BASE),
        Instruction::I32Load(memarg(chunk::CAPACITY)),
        Instruction::LocalTee(CAPACITY),
        Instruction::I32Const((pages * PAGE_BYTES - chunk::BYTES) as i32),
        Instruction::I32LtU,
        Instruction::LocalGet(BASE),
        Instruction::LocalGet(CAPACITY),
        Instruction::I32Add,
        Instruction::LocalTee(LIMIT),
        Instruction::LocalGet(BASE),
        Instruction::I32LeU,
        Instruction::I32Or,
        Instruction::LocalGet(LIMIT),
    ]);
    outside_memory(code);
    code.extend([
        Instruction::I32Or,
        Instruction::LocalGet(BASE),
        Instruction::LocalGet(ARENA_END),
        Instruction::I32LtU,
        Instruction::LocalGet(ARENA),
        Instruction::LocalGet(LIMIT),
        Instruction::I32LtU,
        Instruction::I32And,
        Instruction::I32Or,
        Instruction::LocalGet(BASE),
        Instruction::I32Load(memarg(chunk::NEXT_SPARE)),
        Instruction::LocalTee(NEXT),
        Instruction::LocalGet(BASE),
        Instruction::I32Eq,
        Instruction::I32Or,
    ]);
    return_if(code, EINVAL);
}

// A spare list need not be address ordered. Rescan only the verified prefix
// to check disjointness without using guest memory as scratch. Check the next
// link too so a cycle closing on the last required spare cannot escape.
fn check_prefix(code: &mut Vec<Instruction<'static>>) {
    code.extend([
        Instruction::LocalGet(ARENA),
        Instruction::I32Load(memarg(header::SPARE_HEAD)),
        Instruction::LocalSet(OTHER),
        Instruction::LocalGet(VISITED),
        Instruction::LocalSet(CHECKS_LEFT),
        Instruction::Block(BlockType::Empty),
        Instruction::Loop(BlockType::Empty),
        Instruction::LocalGet(CHECKS_LEFT),
        Instruction::I32Eqz,
        Instruction::BrIf(1),
        Instruction::LocalGet(OTHER),
        Instruction::LocalGet(LIMIT),
        Instruction::I32LtU,
        Instruction::LocalGet(BASE),
        Instruction::LocalGet(OTHER),
        Instruction::LocalGet(OTHER),
        Instruction::I32Load(memarg(chunk::CAPACITY)),
        Instruction::I32Add,
        Instruction::I32LtU,
        Instruction::I32And,
        Instruction::LocalGet(NEXT),
        Instruction::LocalGet(OTHER),
        Instruction::I32Eq,
        Instruction::I32Or,
    ]);
    return_if(code, EINVAL);
    code.extend([
        Instruction::LocalGet(OTHER),
        Instruction::I32Load(memarg(chunk::NEXT_SPARE)),
        Instruction::LocalSet(OTHER),
        Instruction::LocalGet(CHECKS_LEFT),
        Instruction::I32Const(1),
        Instruction::I32Sub,
        Instruction::LocalSet(CHECKS_LEFT),
        Instruction::Br(0),
        Instruction::End,
        Instruction::End,
    ]);
}

fn count_spares(code: &mut Vec<Instruction<'static>>, pages: u32) {
    code.extend([
        Instruction::Block(BlockType::Empty),
        Instruction::Loop(BlockType::Empty),
        Instruction::LocalGet(BASE),
        Instruction::I32Eqz,
        Instruction::BrIf(1),
    ]);
    validate_spare(code, pages);
    check_prefix(code);
    code.extend([
        Instruction::LocalGet(MISSING),
        Instruction::I32Const(1),
        Instruction::I32Sub,
        Instruction::LocalTee(MISSING),
        Instruction::I32Eqz,
    ]);
    return_if(code, 0);
    code.extend([
        Instruction::LocalGet(NEXT),
        Instruction::LocalSet(BASE),
        Instruction::LocalGet(VISITED),
        Instruction::I32Const(1),
        Instruction::I32Add,
        Instruction::LocalSet(VISITED),
        Instruction::Br(0),
        Instruction::End,
        Instruction::End,
    ]);
}

fn reserve_missing(code: &mut Vec<Instruction<'static>>, pages: u32) {
    // MISSING is positive and bounded by the walker. A signed comparison
    // prevents a negative policy from authorizing growth.
    debug_assert!(pages <= u32::MAX / MAX_WALK_CHUNKS as u32);
    code.extend([
        Instruction::LocalGet(MISSING),
        Instruction::LocalGet(MAX_MISSING),
        Instruction::I32GtS,
    ]);
    return_if(code, ENOMEM);
    code.extend([
        Instruction::LocalGet(MISSING),
        Instruction::I32Const(pages as i32),
        Instruction::I32Mul,
        Instruction::MemoryGrow(0),
        Instruction::LocalTee(PAGE),
        Instruction::I32Const(MEMORY_GROW_FAILED),
        Instruction::I32Eq,
    ]);
    return_if(code, ENOMEM);
    // One successful grow proves every new chunk is page aligned, in bounds,
    // and disjoint from both the old memory and the other new chunks.
    code.extend([
        Instruction::LocalGet(MAGIC),
        Instruction::I32Eqz,
        Instruction::If(BlockType::Empty),
    ]);
    initialize_arena(code);
    code.extend([
        Instruction::End,
        Instruction::Loop(BlockType::Empty),
        Instruction::LocalGet(PAGE),
        Instruction::LocalSet(BASE),
    ]);
    grown_chunk(code, BASE, CAPACITY, pages);
    code.extend([
        Instruction::LocalGet(BASE),
        Instruction::LocalGet(CAPACITY),
        Instruction::I32Store(memarg(chunk::CAPACITY)),
        Instruction::LocalGet(BASE),
        Instruction::LocalGet(ARENA),
        Instruction::I32Load(memarg(header::SPARE_HEAD)),
        Instruction::I32Store(memarg(chunk::NEXT_SPARE)),
        Instruction::LocalGet(ARENA),
        Instruction::LocalGet(BASE),
        Instruction::I32Store(memarg(header::SPARE_HEAD)),
        Instruction::LocalGet(PAGE),
        Instruction::I32Const(pages as i32),
        Instruction::I32Add,
        Instruction::LocalSet(PAGE),
        Instruction::LocalGet(MISSING),
        Instruction::I32Const(1),
        Instruction::I32Sub,
        Instruction::LocalTee(MISSING),
        Instruction::BrIf(0),
        Instruction::End,
        Instruction::I32Const(0),
    ]);
}
