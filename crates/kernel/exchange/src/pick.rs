//! One bit per piece. At a group boundary the top bit becomes the next group's
//! predecessor. The first group also looks behind the part or batch.
use super::{BATCH, FILE_NOTES, PIECE_SHIFT, at};
use wasm_encoder::{
    BlockType::Empty,
    Function, InstructionSink,
    ValType::{I32, V128},
};

pub const OWN: u32 = 0;
pub const TWIN: u32 = 1;
pub const NOTES: u32 = 2;
pub const ROOM: u32 = 3;
pub const COUNT: u32 = 4;
pub const BROUGHT: u32 = 5;
pub const NEWEST: u32 = 6;
pub const SEEN: u32 = 7;
pub const NEWS: u32 = 8;

const GROUP: u32 = 9;
const CARRY: u32 = 10;
const MASK: u32 = 11;
const CHECK: u32 = 12;
const PIECE_INDEX: u32 = 13;
const FOUND: u32 = 14;
const SINCE: u32 = 15;
const SPAN: u32 = 16;
const AFTER: u32 = 17;
const SIGN: u32 = 18;

const LANES: i32 = 4;
const ALL: i32 = (1 << LANES) - 1;

pub fn pieces() -> Function {
    let mut f = Function::new([(6, I32), (4, V128)]);
    let c = &mut f.instructions();
    c.local_get(COUNT)
        .i32_const(1)
        .i32_sub()
        .i32_const(BATCH)
        .i32_ge_u()
        .local_get(COUNT)
        .i32_const(LANES - 1)
        .i32_and()
        .i32_or()
        .if_(Empty)
        .unreachable()
        .end();
    c.local_get(TWIN)
        .i32_eqz()
        .if_(Empty)
        .i32_const(0)
        .local_set(NOTES)
        .end();
    c.local_get(NOTES).if_(Empty);
    c.local_get(NOTES)
        .local_get(OWN)
        .i32_const(PIECE_SHIFT)
        .i32_shr_u()
        .i32_const(2)
        .i32_shl()
        .i32_add()
        .local_set(NOTES);
    c.local_get(OWN).if_(Empty);
    c.local_get(NOTES)
        .i32_const(4)
        .i32_sub()
        .i32_load(at(0))
        .local_get(BROUGHT)
        .i32_sub()
        .local_get(NEWEST)
        .local_get(BROUGHT)
        .i32_sub()
        .i32_le_u()
        .local_set(CARRY)
        .end()
        .end();
    // A note counts from Brought up to the newest turn that anybody can note now, both included. Turns go round, so both
    // are distances from Brought.
    c.local_get(BROUGHT).i32x4_splat().local_set(SINCE);
    c.local_get(NEWEST)
        .local_get(BROUGHT)
        .i32_sub()
        .i32x4_splat()
        .local_set(SPAN);
    // Flip the sign bit for the unsigned file clock. Wasm has only signed SIMD i64 comparisons.
    c.i64_const(i64::MIN).i64x2_splat().local_set(SIGN);
    c.local_get(SEEN)
        .i64x2_splat()
        .local_get(SIGN)
        .v128_xor()
        .local_set(AFTER);
    c.loop_(Empty);
    candidates(c);
    crossings(c);
    append(c);
    c.local_get(GROUP)
        .i32_const(LANES)
        .i32_add()
        .local_tee(GROUP)
        .local_get(COUNT)
        .i32_lt_u()
        .br_if(0)
        .end()
        .local_get(FOUND)
        .end();
    f
}

fn candidates(c: &mut InstructionSink<'_>) {
    c.local_get(NOTES).if_(Empty);
    c.local_get(NOTES)
        .local_get(GROUP)
        .i32_const(2)
        .i32_shl()
        .i32_add()
        .v128_load(at(0))
        .local_get(SINCE)
        .i32x4_sub()
        .local_get(SPAN)
        .i32x4_le_u()
        .i32x4_bitmask()
        .local_tee(MASK);
    c.i32_const(1)
        .i32_shl()
        .local_get(CARRY)
        .i32_or()
        .i32_const(ALL)
        .i32_and()
        .local_set(CHECK);
    c.local_get(MASK)
        .i32_const(LANES - 1)
        .i32_shr_u()
        .local_set(CARRY);
    c.else_();
    // No notes means check every writable piece. No twin means use file notes alone.
    c.i32_const(ALL)
        .i32_const(0)
        .local_get(TWIN)
        .select()
        .local_set(MASK)
        .end();
    c.local_get(NEWS).if_(Empty).local_get(MASK);
    for offset in [FILE_NOTES, FILE_NOTES + 16] {
        c.local_get(ROOM)
            .local_get(GROUP)
            .i32_const(3)
            .i32_shl()
            .i32_add()
            .v128_load(at(offset))
            .local_get(SIGN)
            .v128_xor()
            .local_get(AFTER)
            .i64x2_gt_s()
            .i64x2_bitmask();
    }
    c.i32_const(2)
        .i32_shl()
        .i32_or()
        .i32_or()
        .local_set(MASK)
        .end();
}

fn crossings(c: &mut InstructionSink<'_>) {
    c.local_get(CHECK)
        .local_get(MASK)
        .i32_const(ALL)
        .i32_xor()
        .i32_and()
        .local_tee(CHECK)
        .if_(Empty)
        .loop_(Empty);
    index(c, CHECK);
    for ptr in [OWN, TWIN] {
        c.local_get(ptr)
            .local_get(PIECE_INDEX)
            .i32_const(PIECE_SHIFT)
            .i32_shl()
            .i32_add()
            .v128_load(at(0));
    }
    c.v128_xor()
        .v128_any_true()
        .local_get(CHECK)
        .i32_ctz()
        .i32_shl()
        .local_get(MASK)
        .i32_or()
        .local_set(MASK);
    next_bit(c, CHECK);
}

fn append(c: &mut InstructionSink<'_>) {
    c.local_get(MASK).if_(Empty).loop_(Empty);
    index(c, MASK);
    c.local_get(ROOM)
        .local_get(FOUND)
        .i32_const(2)
        .i32_shl()
        .i32_add()
        .local_get(PIECE_INDEX)
        .i32_store(at(0));
    c.local_get(FOUND).i32_const(1).i32_add().local_set(FOUND);
    next_bit(c, MASK);
}

fn index(c: &mut InstructionSink<'_>, bits: u32) {
    c.local_get(GROUP)
        .local_get(bits)
        .i32_ctz()
        .i32_add()
        .local_set(PIECE_INDEX);
}

fn next_bit(c: &mut InstructionSink<'_>, bits: u32) {
    c.local_get(bits)
        .local_get(bits)
        .i32_const(1)
        .i32_sub()
        .i32_and()
        .local_tee(bits)
        .br_if(0)
        .end()
        .end();
}

/// Mark bytes the kernel itself is about to write. A valid wasm32 range has at
/// most 262,144 pieces. Use the inclusive last address so 4 GiB is representable.
pub fn note() -> Function {
    const BASE: u32 = 0;
    const ADDRESS: u32 = 1;
    const BYTES: u32 = 2;
    const TURN: u32 = 3;
    const LAST: u32 = 4;
    let mut f = Function::new([(1, I32)]);
    let c = &mut f.instructions();
    c.local_get(BASE)
        .i32_eqz()
        .local_get(BYTES)
        .i32_eqz()
        .i32_or()
        .if_(Empty)
        .return_()
        .end();
    c.local_get(ADDRESS)
        .local_get(BYTES)
        .i32_add()
        .i32_const(1)
        .i32_sub()
        .local_tee(LAST)
        .local_get(ADDRESS)
        .i32_lt_u()
        .if_(Empty)
        .unreachable()
        .end();
    for index in [ADDRESS, LAST] {
        c.local_get(index)
            .i32_const(PIECE_SHIFT)
            .i32_shr_u()
            .local_set(index);
    }
    c.loop_(Empty);
    c.local_get(BASE)
        .local_get(ADDRESS)
        .i32_const(2)
        .i32_shl()
        .i32_add()
        .local_get(TURN)
        .i32_store(at(0));
    c.local_get(ADDRESS)
        .i32_const(1)
        .i32_add()
        .local_tee(ADDRESS)
        .local_get(LAST)
        .i32_le_u()
        .br_if(0)
        .end()
        .end();
    f
}
