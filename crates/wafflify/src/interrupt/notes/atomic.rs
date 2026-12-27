//! One wrapper per atomic opcode used by this module. Only the effective address is
//! compared. Offset overflow and misalignment trap before a mapped operation can run.
use super::{HEADER, InterruptError, Notes, memarg};
use alloc::vec::Vec;
use wasm_encoder::{
    BlockType, Encode, Function,
    Instruction::*,
    ValType::{self, I32, I64},
};
use wasmparser::{BinaryReader, FunctionBody};

pub(super) const PREFIX: u8 = 0xfe;
const NOTIFY: u8 = 0;
const WAIT32: u8 = 1;
const WAIT64: u8 = 2;
const FENCE: u8 = 3;
const LOAD: u8 = 0x10;
const STORE: u8 = 0x17;
const ADD: u8 = 0x1e;
const CMPXCHG: u8 = 0x48;
// Each family has the same seven shapes, in the threads proposal's order.
const WORDS: [ValType; 7] = [I32, I64, I32, I32, I64, I64, I64];
pub(super) const SLOTS: usize = CMPXCHG as usize + WORDS.len();

#[derive(Clone, Copy)]
struct Atomic {
    opcode: u8,
    align: u8,
    offset: u32,
}

impl Atomic {
    // The source was validated with wasm32, single memory and the threads proposal.
    // Read LEBs even for small opcodes. The same operation can have several encodings.
    fn read(bytes: &[u8]) -> Result<Option<Self>, InterruptError> {
        let Some((&PREFIX, rest)) = bytes.split_first() else {
            return Ok(None);
        };
        let mut r = BinaryReader::new(rest, 1);
        let code = r.read_var_u32()?;
        if code >= SLOTS as u32 {
            return Err(InterruptError::new("unsupported atomic instruction"));
        }
        let opcode = code as u8;
        let align = r.read_var_u32()? as u8;
        let offset = if opcode == FENCE {
            0
        } else {
            r.read_var_u32()?
        };
        Ok(Some(Self {
            opcode,
            align,
            offset,
        }))
    }

    fn operands(self) -> (&'static [ValType], Option<ValType>) {
        match self.opcode {
            NOTIFY => (&[I32], Some(I32)),
            WAIT32 => (&[I32, I64], Some(I32)),
            WAIT64 => (&[I64, I64], Some(I32)),
            FENCE => (&[], None),
            opcode => memory_operands(opcode),
        }
    }
}

fn memory_operands(opcode: u8) -> (&'static [ValType], Option<ValType>) {
    let ty = WORDS[usize::from(opcode - LOAD) % WORDS.len()];
    let one: &[ValType] = if ty == I32 { &[I32] } else { &[I64] };
    let two: &[ValType] = if ty == I32 { &[I32, I32] } else { &[I64, I64] };
    match opcode {
        ..STORE => (&[], Some(ty)),
        STORE..ADD => (one, None),
        ADD..CMPXCHG => (one, Some(ty)),
        _ => (two, Some(ty)),
    }
}

pub(super) struct Used {
    slots: [Option<(Atomic, u32)>; SLOTS],
    next: u32,
}

impl Used {
    pub fn new(first: u32) -> Self {
        Self {
            slots: [None; SLOTS],
            next: first,
        }
    }

    pub fn scan(&mut self, bytes: &[u8], body: &FunctionBody<'_>) -> Result<(), InterruptError> {
        let mut ops = body.get_operators_reader()?;
        while !ops.eof() {
            let start = ops.original_position() as usize;
            ops.read()?;
            let Some(op) = Atomic::read(&bytes[start..ops.original_position() as usize])? else {
                continue;
            };
            self.slots[usize::from(op.opcode)] = Some((op, 0));
        }
        Ok(())
    }

    pub fn assign(&mut self) {
        for (_, index) in self.slots.iter_mut().flatten() {
            *index = self.next;
            self.next += 1;
        }
    }

    pub fn end(&self) -> u32 {
        self.next
    }

    pub fn replace(&self, bytes: &[u8], out: &mut Vec<u8>) -> Result<bool, InterruptError> {
        let Some(op) = Atomic::read(bytes)? else {
            return Ok(false);
        };
        let Some((_, index)) = self.slots[usize::from(op.opcode)] else {
            return Err(InterruptError::new("missing atomic wrapper"));
        };
        if op.opcode != FENCE {
            I32Const(op.offset as i32).encode(out);
        }
        Call(index).encode(out);
        Ok(true)
    }
}

impl Notes {
    pub fn add_atomics(&mut self, host: u32, waits: [u32; 2]) {
        for slot in 0..SLOTS {
            let Some((op, _)) = self.atomic.slots[slot] else {
                continue;
            };
            if op.opcode == FENCE {
                self.fence(host);
                continue;
            }
            let (operands, result) = op.operands();
            let mut params = alloc::vec![I32];
            params.extend_from_slice(operands);
            params.push(I32);
            let mut f = Function::new([]);
            effective(&mut f, (params.len() - 1) as u32, op.align);
            self.mapped(&mut f, (params.len() - 1) as u32);
            f.instruction(&If(result.map_or(BlockType::Empty, BlockType::Result)));
            dispatch(&mut f, host, op.opcode, operands, result);
            f.instruction(&Else);
            private(&mut f, op, operands.len(), waits);
            f.instruction(&End);
            self.helper(&params, result.as_slice(), f);
        }
    }

    fn bound(&self, f: &mut Function, offset: u32) {
        f.instruction(&I32Const(0))
            .instruction(&I32AtomicLoad(wasm_encoder::MemArg {
                align: 2,
                ..memarg(self.base - HEADER + offset)
            }));
    }

    fn mapped(&self, f: &mut Function, high: u32) {
        // High is inclusive, so a mapping can reach the last byte of wasm32. Zero means empty.
        f.instruction(&LocalGet(0));
        self.bound(f, 0);
        f.instruction(&I32GeU).instruction(&LocalGet(0));
        self.bound(f, 4);
        f.instruction(&LocalTee(high))
            .instruction(&I32LeU)
            .instruction(&I32And)
            .instruction(&LocalGet(high))
            .instruction(&I32Eqz)
            .instruction(&I32Eqz)
            .instruction(&I32And);
    }

    fn fence(&mut self, host: u32) {
        let mut f = Function::new([]);
        self.bound(&mut f, 4);
        f.instruction(&If(BlockType::Empty))
            .instruction(&I32Const(i32::from(FENCE)))
            .instruction(&I32Const(0))
            .instruction(&I64Const(0))
            .instruction(&I64Const(0))
            .instruction(&Call(host))
            .instruction(&Drop)
            .instruction(&End)
            .instruction(&AtomicFence(wasm_encoder::Ordering::SeqCst));
        self.helper(&[], &[], f);
    }
}

fn effective(f: &mut Function, offset: u32, align: u8) {
    f.instruction(&LocalGet(0))
        .instruction(&LocalGet(offset))
        .instruction(&I32Add)
        .instruction(&LocalTee(0))
        .instruction(&LocalGet(offset))
        .instruction(&I32LtU);
    if align != 0 {
        f.instruction(&LocalGet(0))
            .instruction(&I32Const((1 << align) - 1))
            .instruction(&I32And)
            .instruction(&I32Or);
    }
    f.instruction(&If(BlockType::Empty))
        .instruction(&Unreachable)
        .instruction(&End);
}

fn dispatch(
    f: &mut Function,
    host: u32,
    opcode: u8,
    operands: &[ValType],
    result: Option<ValType>,
) {
    f.instruction(&I32Const(i32::from(opcode)))
        .instruction(&LocalGet(0));
    for i in 0..2 {
        if let Some(ty) = operands.get(i) {
            f.instruction(&LocalGet(i as u32 + 1));
            if *ty == I32 {
                f.instruction(&I64ExtendI32U);
            }
            continue;
        }
        f.instruction(&I64Const(0));
    }
    f.instruction(&Call(host));
    match result {
        None => {
            f.instruction(&Drop);
        }
        Some(I32) => {
            f.instruction(&I32WrapI64);
        }
        _ => {}
    }
}

fn private(f: &mut Function, op: Atomic, operands: usize, waits: [u32; 2]) {
    for i in 0..=operands as u32 {
        f.instruction(&LocalGet(i));
    }
    if matches!(op.opcode, WAIT32 | WAIT64) {
        f.instruction(&I32Const(0))
            .instruction(&Call(waits[usize::from(op.opcode - WAIT32)]));
        return;
    }
    f.raw([PREFIX, op.opcode, op.align, 0]);
}
