//! Exchange a whole part in bounded batches. Only the host imports touch the file.
//! The list is guest memory. Load each number once and check it before computing offsets.
use super::{
    BATCH, DIFFERS, FILE_NOTES, MARK, MERGE, PICK, PIECE, PIECE_SHIFT, RAISE, READ_HOME, STAGE,
    WRITE, at, pick::*,
};
use wasm_encoder::{BlockType::Empty, Function, InstructionSink, ValType::I32};

const ALONE: u32 = 9;
const FIRST: u32 = 10;
const LENGTH: u32 = 11;
const FOUND: u32 = 12;
const LOCAL: u32 = 13;
const PIECE_NO: u32 = 14;
const FROM: u32 = 15;
const EXTENT: u32 = 16;
const RANGE: u32 = 17;
const RAISED: u32 = 18;

pub fn part() -> Function {
    let mut f = Function::new([(9, I32)]);
    let c = &mut f.instructions();
    // The caller got the part size from the kernel. Bound it even on an invalid call.
    c.local_get(COUNT)
        .i32_const(1)
        .i32_sub()
        .i32_const(1 << (32 - PIECE_SHIFT))
        .i32_ge_u()
        .if_(Empty)
        .unreachable()
        .end();
    c.loop_(Empty);
    c.local_get(COUNT)
        .local_get(FIRST)
        .i32_sub()
        .local_tee(LENGTH)
        .i32_const(BATCH)
        .i32_gt_u()
        .if_(Empty)
        .i32_const(BATCH)
        .local_set(LENGTH)
        .end();
    c.local_get(NEWS).if_(Empty);
    c.local_get(COUNT)
        .i32_const(PIECE_SHIFT)
        .i32_shl()
        .local_get(FIRST)
        .i32_const(3)
        .i32_shl()
        .i32_add();
    c.local_get(ROOM)
        .i32_const(FILE_NOTES as i32)
        .i32_add()
        .local_get(LENGTH)
        .i32_const(3)
        .i32_shl()
        .call(READ_HOME)
        .end();
    scan(c);
    c.local_get(FOUND).if_(Empty).loop_(Empty);
    c.local_get(ROOM)
        .local_get(FOUND)
        .i32_const(1)
        .i32_sub()
        .local_tee(FOUND)
        .i32_const(2)
        .i32_shl()
        .i32_add()
        .i32_load(at(0))
        .local_tee(LOCAL)
        .local_get(LENGTH)
        .i32_ge_u()
        .if_(Empty)
        .unreachable()
        .end();
    c.local_get(FIRST)
        .local_get(LOCAL)
        .i32_add()
        .local_tee(PIECE_NO)
        .i32_const(PIECE_SHIFT)
        .i32_shl()
        .local_set(FROM);
    c.i32_const(PIECE).local_set(EXTENT);
    c.local_get(TWIN).if_(Empty);
    writable(c);
    c.else_()
        .local_get(FROM)
        .local_get(OWN)
        .local_get(FROM)
        .i32_add()
        .local_get(EXTENT)
        .call(READ_HOME)
        .end();
    c.local_get(FOUND).br_if(0).end().end();
    c.local_get(FIRST)
        .local_get(LENGTH)
        .i32_add()
        .local_tee(FIRST)
        .local_get(COUNT)
        .i32_lt_u()
        .br_if(0)
        .end();
    c.local_get(RAISED).end();
    f
}

fn scan(c: &mut InstructionSink<'_>) {
    c.local_get(OWN)
        .local_get(FIRST)
        .i32_const(PIECE_SHIFT)
        .i32_shl()
        .i32_add();
    c.local_get(TWIN)
        .local_get(FIRST)
        .i32_const(PIECE_SHIFT)
        .i32_shl()
        .i32_add()
        .i32_const(0)
        .local_get(TWIN)
        .select();
    for local in [NOTES, ROOM, LENGTH, BROUGHT, NEWEST, SEEN, NEWS] {
        c.local_get(local);
    }
    c.call(PICK).local_set(FOUND);
}

fn writable(c: &mut InstructionSink<'_>) {
    // Compare the ends only when nobody else has published this piece.
    c.local_get(NEWS).if_(wasm_encoder::BlockType::Result(I32));
    c.local_get(ROOM)
        .local_get(LOCAL)
        .i32_const(3)
        .i32_shl()
        .i32_add()
        .i64_load(at(FILE_NOTES))
        .local_get(SEEN)
        .i64_le_u();
    c.else_().i32_const(1).end().if_(Empty);
    pair(c);
    c.call(DIFFERS)
        .local_tee(RANGE)
        .i32_const(16)
        .i32_shr_u()
        .local_get(RANGE)
        .i32_const(0xffff)
        .i32_and()
        .i32_sub()
        .local_set(EXTENT);
    c.local_get(FROM)
        .local_get(RANGE)
        .i32_const(0xffff)
        .i32_and()
        .i32_add()
        .local_set(FROM)
        .end();
    c.local_get(EXTENT).if_(Empty);
    transfer(c, READ_HOME);
    pair(c);
    c.local_get(ROOM)
        .i32_const(STAGE)
        .i32_add()
        .local_get(EXTENT)
        .local_get(ALONE)
        .call(MERGE)
        .if_(Empty);
    c.local_get(RAISED)
        .i32_eqz()
        .if_(Empty)
        .call(RAISE)
        .i32_const(1)
        .local_set(RAISED)
        .end();
    c.local_get(PIECE_NO).call(MARK);
    transfer(c, WRITE);
    c.end().end();
}

fn pair(c: &mut InstructionSink<'_>) {
    for base in [OWN, TWIN] {
        c.local_get(base).local_get(FROM).i32_add();
    }
}

fn transfer(c: &mut InstructionSink<'_>, function: u32) {
    c.local_get(FROM)
        .local_get(ROOM)
        .i32_const(STAGE)
        .i32_add()
        .local_get(EXTENT)
        .call(function);
}
