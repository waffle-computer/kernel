//! A twin exists only on writable mappings. The first and last comparisons can skip
//! unchanged ends when the file has no news. Only the merge samples decide what goes out.
use super::{PIECE, PUT, VECTOR, WORD, at};
use wasm_encoder::{
    BlockType::Empty,
    Function, InstructionSink, MemArg,
    ValType::{I32, V128},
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

/// The common case is one successful CAS of eight bytes. When a store came between, only
/// the half that failed is split, down to single bytes, and each part is tried once.
/// An aligned number that no other thread stored into therefore arrives in one piece,
/// and a thread writing next door cannot keep the exchange spinning.
/// Called with a changed value, and with both values cut to `width` bytes.
pub fn put(width: i32) -> Function {
    const ADDRESS: u32 = 0;
    const SAMPLED: u32 = 1;
    const AFTER: u32 = 2;
    let place = MemArg {
        align: width.trailing_zeros(),
        ..at(0)
    };
    let mut f = Function::new([]);
    let c = &mut f.instructions();
    for word in [ADDRESS, SAMPLED, AFTER] {
        c.local_get(word);
    }
    match width {
        8 => c.i64_atomic_rmw_cmpxchg(place),
        4 => c.i64_atomic_rmw32_cmpxchg_u(place),
        2 => c.i64_atomic_rmw16_cmpxchg_u(place),
        _ => c.i64_atomic_rmw8_cmpxchg_u(place),
    };
    if width == 1 {
        c.drop().end();
        return f;
    }
    c.local_get(SAMPLED).i64_eq().if_(Empty).return_().end();
    let half = width / 2;
    let bits = i64::from(half) * 8;
    for from in [0, half] {
        let part = |c: &mut InstructionSink<'_>, word| {
            c.local_get(word)
                .i64_const(i64::from(from) * 8)
                .i64_shr_u()
                .i64_const((1 << bits) - 1)
                .i64_and();
        };
        put_changed(c, half, from, [SAMPLED, AFTER], part);
    }
    c.end();
    f
}

/// `part` pushes the `width` bytes at `from` of one local, first what was sampled, then
/// what comes after. Both callers have the address of the copy as their first argument.
fn put_changed(
    c: &mut InstructionSink<'_>,
    width: i32,
    from: i32,
    [sampled, after]: [u32; 2],
    part: impl Fn(&mut InstructionSink<'_>, u32),
) {
    part(c, sampled);
    part(c, after);
    c.i64_ne().if_(Empty).local_get(OWN);
    if from != 0 {
        c.i32_const(from).i32_add();
    }
    part(c, sampled);
    part(c, after);
    c.call(PUT + width.trailing_zeros()).end();
}

pub fn bytes() -> Function {
    let mut f = Function::new([(4, V128)]);
    let c = &mut f.instructions();
    // A read-only mapping has nothing to send out, and its copy is already current.
    c.local_get(TWIN)
        .i32_eqz()
        .if_(Empty)
        .i32_const(0)
        .return_()
        .end();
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
        let part = |c: &mut InstructionSink<'_>, vector| {
            c.local_get(vector).i64x2_extract_lane(lane);
        };
        put_changed(c, WORD, i32::from(lane) * WORD, [MINE, NOW], part);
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
