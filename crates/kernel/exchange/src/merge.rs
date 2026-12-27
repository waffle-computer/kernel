//! A twin exists only on writable mappings. The first and last comparisons can skip
//! unchanged ends when the file has no news. Only the merge samples decide what goes out.
use super::{PIECE, PUT, VECTOR, at};
use wasm_encoder::{
    BlockType::Empty,
    Function, InstructionSink,
    ValType::{I32, I64, V128},
};

const OWN: u32 = 0;
const TWIN: u32 = 1;
const FILE: u32 = 2;
const SIZE: u32 = 3;
const ALONE: u32 = 4;
const MINE: u32 = 5;
const STORED: u32 = 6;
const NOW: u32 = 7;
const CHANGED: u32 = 8;

/// The common case is one successful word CAS. On contention, try each unchanged
/// byte once. A thread writing next door cannot keep the exchange spinning.
pub fn put() -> Function {
    const ADDRESS: u32 = 0;
    const SAMPLED: u32 = 1;
    const AFTER: u32 = 2;
    const THERE: u32 = 3;
    const LEFT: u32 = 4;
    let mut f = Function::new([(1, I64), (1, I32)]);
    let c = &mut f.instructions();
    c.local_get(ADDRESS)
        .local_get(SAMPLED)
        .local_get(AFTER)
        .i64_atomic_rmw_cmpxchg(wasm_encoder::MemArg { align: 3, ..at(0) })
        .local_tee(THERE)
        .local_get(SAMPLED)
        .i64_eq()
        .if_(Empty)
        .return_()
        .end();
    c.i32_const(8).local_set(LEFT).loop_(Empty);
    c.local_get(THERE)
        .local_get(SAMPLED)
        .i64_xor()
        .i32_wrap_i64()
        .i32_extend8_s()
        .i32_eqz();
    c.local_get(SAMPLED)
        .local_get(AFTER)
        .i64_xor()
        .i32_wrap_i64()
        .i32_extend8_s()
        .i32_eqz()
        .i32_eqz();
    c.i32_and().if_(Empty);
    c.local_get(ADDRESS)
        .local_get(SAMPLED)
        .i32_wrap_i64()
        .local_get(AFTER)
        .i32_wrap_i64()
        .i32_atomic_rmw8_cmpxchg_u(at(0))
        .drop()
        .end();
    for word in [SAMPLED, AFTER, THERE] {
        c.local_get(word).i64_const(8).i64_shr_u().local_set(word);
    }
    c.local_get(ADDRESS)
        .i32_const(1)
        .i32_add()
        .local_set(ADDRESS);
    c.local_get(LEFT)
        .i32_const(1)
        .i32_sub()
        .local_tee(LEFT)
        .br_if(0)
        .end()
        .end();
    f
}

pub fn bytes() -> Function {
    let mut f = Function::new([(4, V128)]);
    let c = &mut f.instructions();
    c.local_get(SIZE)
        .i32_const(1)
        .i32_sub()
        .i32_const(PIECE)
        .i32_ge_u()
        .local_get(SIZE)
        .i32_const(VECTOR - 1)
        .i32_and()
        .i32_or()
        .if_(Empty)
        .unreachable()
        .end();
    c.loop_(Empty);
    c.local_get(OWN)
        .v128_load(at(0))
        .local_tee(MINE)
        .local_get(TWIN)
        .v128_load(at(0))
        .i8x16_eq()
        .v128_not()
        .local_tee(CHANGED)
        .local_get(STORED)
        .v128_or()
        .local_set(STORED);
    c.local_get(FILE)
        .local_get(MINE)
        .local_get(FILE)
        .v128_load(at(0))
        .local_get(CHANGED)
        .v128_bitselect()
        .local_tee(NOW)
        .v128_store(at(0));
    c.local_get(TWIN).local_get(NOW).v128_store(at(0));
    c.local_get(NOW)
        .local_get(MINE)
        .v128_xor()
        .v128_any_true()
        .if_(Empty);
    c.local_get(ALONE)
        .if_(Empty)
        .local_get(OWN)
        .local_get(NOW)
        .v128_store(at(0))
        .else_();
    for lane in 0..=1 {
        put_lane(c, lane);
    }
    c.end().end();
    for ptr in [OWN, TWIN, FILE] {
        c.local_get(ptr).i32_const(VECTOR).i32_add().local_set(ptr);
    }
    c.local_get(SIZE)
        .i32_const(VECTOR)
        .i32_sub()
        .local_tee(SIZE)
        .br_if(0)
        .end();
    c.local_get(STORED).v128_any_true().end();
    f
}

fn put_lane(c: &mut InstructionSink<'_>, lane: u8) {
    c.local_get(MINE)
        .i64x2_extract_lane(lane)
        .local_get(NOW)
        .i64x2_extract_lane(lane)
        .i64_ne()
        .if_(Empty);
    c.local_get(OWN);
    if lane != 0 {
        c.i32_const(8).i32_add();
    }
    c.local_get(MINE)
        .i64x2_extract_lane(lane)
        .local_get(NOW)
        .i64x2_extract_lane(lane)
        .call(PUT)
        .end();
}

/// Zero for no change. Otherwise two unsigned 16-bit offsets, first and past the last vector.
pub fn differs() -> Function {
    const FROM: u32 = 2;
    const TO: u32 = 3;
    let mut f = Function::new([(2, I32)]);
    let c = &mut f.instructions();
    c.block(Empty).loop_(Empty);
    unequal(c, FROM);
    c.br_if(1)
        .local_get(FROM)
        .i32_const(VECTOR)
        .i32_add()
        .local_tee(FROM)
        .i32_const(PIECE)
        .i32_lt_u()
        .br_if(0)
        .i32_const(0)
        .return_()
        .end()
        .end();
    c.i32_const(PIECE).local_set(TO).block(Empty).loop_(Empty);
    c.local_get(TO)
        .i32_const(VECTOR)
        .i32_sub()
        .local_tee(TO)
        .local_get(FROM)
        .i32_eq()
        .br_if(1);
    unequal(c, TO);
    c.i32_eqz().br_if(0).end().end();
    c.local_get(TO)
        .i32_const(VECTOR)
        .i32_add()
        .i32_const(16)
        .i32_shl()
        .local_get(FROM)
        .i32_or()
        .end();
    f
}

fn unequal(c: &mut InstructionSink<'_>, index: u32) {
    for ptr in [OWN, TWIN] {
        c.local_get(ptr).local_get(index).i32_add().v128_load(at(0));
    }
    c.v128_xor().v128_any_true();
}
