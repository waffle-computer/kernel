//! Per-instance helpers on the program's own memory. Keeping their scratch in parameters
//! leaves the fork transform's saved locals alone. Rewind copies call these same helpers.

mod atomic;
mod range;

use super::{InterruptError, Profile};
use crate::runtime::memarg;
use alloc::vec::Vec;
use wasm_encoder::{
    Encode, Function,
    Instruction::*,
    ValType::{self, *},
};
use wasmparser::{Operator, Parser, Payload};

pub(super) const IMPORT: &str = "__waffle_atomic";
pub(super) const GLOBALS: u32 = 2;
const BASE: &str = "store_notes";
const TURN: &str = "note_turn";
const INITIAL_TURN: i32 = 2;
const PIECE_SHIFT: i32 = 14;
const WORD_SHIFT: i32 = 2;
const PAGE: u64 = 65536;
const HEADER: u32 = 16;
const NOTE_BYTES: u32 = 1 << (u32::BITS - PIECE_SHIFT as u32 + WORD_SHIFT as u32);
// Wafflify ships separately from the kernel. A test compares this reservation with
// the kernel's StoreNotes. A thread that finds all rooms taken gets one elsewhere, so
// their number doesn't limit how many threads a program can have.
const ROOMS: u32 = 33;
const ROOM: u32 = 32 * 1024;
const VALUES: [ValType; 5] = [I32, I64, F32, F64, V128];
pub(super) const MAX_HELPERS: u32 = VALUES.len() as u32 + range::HELPERS + atomic::SLOTS as u32;

pub(super) struct Notes {
    base: u32,
    turn: u32,
    first: u32,
    pub range: u32,
    atomic: atomic::Used,
    pub bodies: Vec<Vec<u8>>,
    pub types: Vec<u8>,
}

impl Notes {
    pub fn new(
        bytes: &[u8],
        address: u32,
        profile: Profile,
        initial: u64,
        first: u32,
        global: u32,
    ) -> Result<Self, InterruptError> {
        if profile != Profile::Supervised {
            return Err(InterruptError::new(
                "store notes require supervised shared memory",
            ));
        }
        let end = u64::from(address) + u64::from(HEADER + NOTE_BYTES + ROOMS * ROOM);
        if address == 0 || !address.is_multiple_of(HEADER) || end > initial * PAGE {
            return Err(InterruptError::new(
                "store notes need an aligned reservation in initial memory",
            ));
        }
        let mut notes = Self {
            base: address + HEADER,
            turn: global + 1,
            first,
            range: first + VALUES.len() as u32,
            atomic: atomic::Used::new(first + VALUES.len() as u32 + range::HELPERS),
            bodies: Vec::new(),
            types: Vec::new(),
        };
        for value in VALUES {
            notes.store(value);
        }
        notes.ranges();
        for payload in Parser::new(0).parse_all(bytes) {
            if let Payload::CodeSectionEntry(body) = payload? {
                notes.atomic.scan(bytes, &body)?;
            }
        }
        notes.atomic.assign();
        Ok(notes)
    }

    pub fn count(&self) -> u32 {
        self.atomic.end() - self.first
    }

    pub fn globals(&self, out: &mut Vec<u8>) {
        for (mutable, value) in [(false, self.base as i32), (true, INITIAL_TURN)] {
            I32.encode(out);
            out.push(u8::from(mutable));
            I32Const(value).encode(out);
            End.encode(out);
        }
    }

    pub fn exports(&self, out: &mut Vec<u8>) {
        for (name, index) in [(BASE, self.turn - 1), (TURN, self.turn)] {
            name.encode(out);
            wasm_encoder::ExportKind::Global.encode(out);
            index.encode(out);
        }
    }

    fn helper(&mut self, params: &[ValType], results: &[ValType], mut body: Function) {
        const FUNCTION: u8 = 0x60;
        self.types.push(FUNCTION);
        params.encode(&mut self.types);
        results.encode(&mut self.types);
        body.instruction(&End);
        self.bodies.push(body.into_raw_body());
    }

    fn note(&self, f: &mut Function) {
        f.instruction(&I32Const(WORD_SHIFT))
            .instruction(&I32Shl)
            .instruction(&GlobalGet(self.turn))
            .instruction(&I32Store(memarg(self.base)));
    }

    // Return the original address and value. The original instruction still applies its
    // full static offset (including overflow traps), alignment, truncation and lane.
    fn store(&mut self, value: ValType) {
        let mut f = Function::new([]);
        f.instruction(&LocalGet(0))
            .instruction(&LocalGet(2))
            .instruction(&I32Add)
            .instruction(&I32Const(PIECE_SHIFT))
            .instruction(&I32ShrU);
        self.note(&mut f);
        f.instruction(&LocalGet(0)).instruction(&LocalGet(1));
        self.helper(&[I32, value, I32], &[I32, value], f);
    }

    pub fn before(
        &self,
        operator: &Operator<'_>,
        bytes: &[u8],
        out: &mut Vec<u8>,
    ) -> Result<bool, InterruptError> {
        if let Some((value, offset)) = store(operator) {
            I32Const(offset as i32).encode(out);
            Call(self.first + value).encode(out);
            out.extend_from_slice(bytes);
            return Ok(true);
        }
        self.atomic.replace(bytes, out)
    }
}

fn store(op: &Operator<'_>) -> Option<(u32, u64)> {
    use Operator::*;
    let (ty, arg) = match op {
        I32Store { memarg } | I32Store8 { memarg } | I32Store16 { memarg } => (I32, memarg),
        I64Store { memarg }
        | I64Store8 { memarg }
        | I64Store16 { memarg }
        | I64Store32 { memarg } => (I64, memarg),
        F32Store { memarg } => (F32, memarg),
        F64Store { memarg } => (F64, memarg),
        V128Store { memarg }
        | V128Store8Lane { memarg, .. }
        | V128Store16Lane { memarg, .. }
        | V128Store32Lane { memarg, .. }
        | V128Store64Lane { memarg, .. } => (V128, memarg),
        _ => return None,
    };
    Some((
        VALUES.iter().position(|&value| value == ty)? as u32,
        arg.offset,
    ))
}

/// A conservative upper bound while sizing fork bodies, before the helper indices exist.
pub(super) fn growth(instruction: &wasm_encoder::Instruction<'_>) -> usize {
    use wasm_encoder::Instruction::*;
    const CALL: usize = 1 + crate::emit::CALL_INDEX_BYTES;
    const OFFSET: usize = 1 + 5;
    match instruction {
        MemoryCopy { .. } | MemoryFill(_) | MemoryInit { .. } => CALL,
        I32Store(_)
        | I32Store8(_)
        | I32Store16(_)
        | I64Store(_)
        | I64Store8(_)
        | I64Store16(_)
        | I64Store32(_)
        | F32Store(_)
        | F64Store(_)
        | V128Store(_)
        | V128Store8Lane { .. }
        | V128Store16Lane { .. }
        | V128Store32Lane { .. }
        | V128Store64Lane { .. } => CALL + OFFSET,
        // The existing growth rules already count the supervised wait call.
        MemoryAtomicWait32(_) | MemoryAtomicWait64(_) => 0,
        _ => {
            let mut encoded = Vec::new();
            instruction.encode(&mut encoded);
            if encoded.first() == Some(&atomic::PREFIX) {
                CALL + OFFSET
            } else {
                0
            }
        }
    }
}
