//! Instructions that move many bytes at once.
//!
//! One `memory.fill` can write 4 GiB, which takes longer than half a second, and no check comes
//! before it is through. So such an instruction takes what it moves off the countdown, and a long
//! fill or copy is done in pieces with a check after each. A handler that runs in between finds
//! the memory half done, as on Linux, where a signal can come in the middle of a string
//! instruction.
//!
//! This is the work of a few functions that the pass puts before the module's own ones, so that
//! those keep their order and stay the last. An instruction with a small constant length stays as
//! it is. For any other length a compiler has a local, so the test for a small one comes right
//! before the instruction: a call for each of the many short moves of a program is slow.

use super::code::{self, op};
use alloc::vec::Vec;
use wasm_encoder::Encode;
use wasmparser::Operator;

/// The functions, in their order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Helper {
    /// Takes the bytes on the stack off the countdown, and leaves them there.
    Count = 0,
    /// The same for entries of a table.
    CountEntries = 1,
    Fill = 2,
    Copy = 3,
}

/// What the instruction before a move says of its length.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Length {
    Constant(u32),
    /// It is in this local.
    Local(u32),
}

/// The helpers of a module without a memory, where nothing can fill or copy one.
const WITHOUT_MEMORY: u32 = 2;
const WITH_MEMORY: u32 = 4;

/// How many bytes count as much as one loop turn, as a power of two.
const BYTES_SHIFT: u8 = 8;
/// What is done in one piece. At the usual interval the check after it asks the host.
const PIECE: i32 = 1 << 20;
/// A length up to this is not counted. A loop of such instructions is stopped by its own check.
const UNCOUNTED: u32 = 1024;
/// An entry of a table takes an engine about as long as so many bytes, as a power of two.
const ENTRY_SHIFT: u8 = 6;

/// Parameters of a fill or a copy, and the local that holds the length of one piece.
const TO: u8 = 0;
const VALUE: u8 = 1;
const FROM: u8 = 1;
const LENGTH: u8 = 2;
const PIECE_NOW: u8 = 3;

const FILL: [u8; 3] = [op::MISC, op::MEMORY_FILL, 0];
const COPY: [u8; 4] = [op::MISC, op::MEMORY_COPY, 0, 0];

impl Helper {
    /// What stands in for an instruction, or before it.
    pub fn of(operator: &Operator<'_>) -> Option<Helper> {
        match operator {
            Operator::MemoryFill { .. } => Some(Helper::Fill),
            Operator::MemoryCopy { .. } => Some(Helper::Copy),
            Operator::MemoryInit { .. } => Some(Helper::Count),
            Operator::TableInit { .. }
            | Operator::TableCopy { .. }
            | Operator::TableGrow { .. }
            | Operator::TableFill { .. } => Some(Helper::CountEntries),
            _ => None,
        }
    }

    /// Whether it does what the instruction does. The others only count, and the instruction
    /// follows: a segment is not longer than the program, and an engine limits its tables.
    pub fn replaces(self) -> bool {
        matches!(self, Helper::Fill | Helper::Copy)
    }

    /// The largest constant length that is not counted.
    pub fn uncounted(self) -> u32 {
        match self {
            Helper::CountEntries => UNCOUNTED >> ENTRY_SHIFT,
            _ => UNCOUNTED,
        }
    }
}

/// What comes before a move whose length is in `local`: it opens an `if` for a long one, to which
/// the three operands go. Its type is that of the helpers that move.
pub(super) fn if_long(local: u32, moves_type: u32, out: &mut Vec<u8>) {
    out.push(op::LOCAL_GET);
    local.encode(out);
    out.push(op::I32_CONST);
    (UNCOUNTED as i32).encode(out);
    out.extend([op::I32_GT_U, op::IF]);
    i64::from(moves_type).encode(out);
}

/// How many functions the pass puts before those of a module.
pub(super) fn helpers(memory: bool) -> u32 {
    if memory { WITH_MEMORY } else { WITHOUT_MEMORY }
}

/// Whether each helper, in their order, takes one i32 and answers it. The others take three and
/// answer none.
pub(super) fn counts(helpers: u32) -> impl Iterator<Item = bool> {
    (0..helpers).map(|helper| helper < WITHOUT_MEMORY)
}

/// What the bodies need to know of the module.
pub(super) struct Places {
    pub note_range: Option<u32>,
    /// The index of the first helper.
    pub first: u32,
    pub countdown: u32,
    pub fatal: u32,
    pub interval: u32,
}

impl Places {
    /// The bodies of the first `helpers` functions, without their sizes.
    pub fn bodies(&self, checkpoint: &[u8], helpers: u32) -> Vec<Vec<u8>> {
        let mut bodies = alloc::vec![self.count(), self.count_entries()];
        if helpers == WITH_MEMORY {
            bodies.push(self.fill(checkpoint));
            bodies.push(self.copy(checkpoint));
        }
        bodies
    }

    fn global(&self, opcode: u8, out: &mut Vec<u8>) {
        out.push(opcode);
        self.countdown.encode(out);
    }

    fn call(&self, helper: Helper, out: &mut Vec<u8>) {
        out.push(op::CALL);
        (self.first + helper as u32).encode(out);
    }

    /// The countdown never gets to zero by this: a checkpoint looks for zero after it has taken
    /// one off.
    fn count(&self) -> Vec<u8> {
        let turns = [op::LOCAL_GET, 0, op::I32_CONST, BYTES_SHIFT, op::I32_SHR_U];
        let mut out = alloc::vec![0];
        out.extend(turns);
        self.global(op::GLOBAL_GET, &mut out);
        out.extend([op::I32_GE_U, op::IF, op::VOID, op::I32_CONST]);
        (self.interval as i32).encode(&mut out);
        self.global(op::GLOBAL_SET, &mut out);
        out.extend(code::host_check(self.fatal));
        out.push(op::ELSE);
        self.global(op::GLOBAL_GET, &mut out);
        out.extend(turns);
        out.push(op::I32_SUB);
        self.global(op::GLOBAL_SET, &mut out);
        out.extend([op::END, op::LOCAL_GET, 0, op::END]);
        out
    }

    fn count_entries(&self) -> Vec<u8> {
        let mut out = alloc::vec![0, op::LOCAL_GET, 0, op::I32_CONST, ENTRY_SHIFT, op::I32_SHL];
        self.call(Helper::Count, &mut out);
        out.extend([op::DROP, op::LOCAL_GET, 0, op::END]);
        out
    }

    /// `local.set 3` with the length of the next piece, counted.
    fn piece(&self, out: &mut Vec<u8>) {
        out.extend([op::LOCAL_GET, LENGTH, op::I32_CONST]);
        PIECE.encode(out);
        out.extend([op::LOCAL_GET, LENGTH, op::I32_CONST]);
        PIECE.encode(out);
        out.extend([op::I32_LT_U, op::SELECT]);
        self.call(Helper::Count, out);
        out.extend([op::LOCAL_SET, PIECE_NOW]);
    }

    fn move_bytes(&self, instruction: &[u8], out: &mut Vec<u8>) {
        if let Some(note) = self.note_range {
            wasm_encoder::Instruction::Call(note).encode(out);
        }
        out.extend_from_slice(instruction);
    }

    fn fill(&self, checkpoint: &[u8]) -> Vec<u8> {
        let mut out = alloc::vec![1, 1, op::I32];
        at_once(self, &FILL, &mut out);
        refuse_outside(TO, &FILL, &mut out);
        out.extend([op::LOOP, op::VOID]);
        out.extend_from_slice(checkpoint);
        self.piece(&mut out);
        out.extend([op::LOCAL_GET, TO, op::LOCAL_GET, VALUE]);
        out.extend([op::LOCAL_GET, PIECE_NOW]);
        self.move_bytes(&FILL, &mut out);
        step(TO, op::I32_ADD, &mut out);
        again(&mut out);
        out.push(op::END);
        out
    }

    /// From the end when the target lies behind the source, so that no piece overwrites what a
    /// later one reads.
    fn copy(&self, checkpoint: &[u8]) -> Vec<u8> {
        let mut out = alloc::vec![1, 1, op::I32];
        at_once(self, &COPY, &mut out);
        refuse_outside(TO, &COPY, &mut out);
        refuse_outside(FROM, &COPY, &mut out);
        out.extend([op::LOCAL_GET, TO, op::LOCAL_GET, FROM]);
        out.extend([op::I32_GT_U, op::IF, op::VOID]);
        out.extend([op::LOOP, op::VOID]);
        out.extend_from_slice(checkpoint);
        self.piece(&mut out);
        for at in [TO, FROM] {
            out.extend([op::LOCAL_GET, at, op::LOCAL_GET, LENGTH, op::I32_ADD]);
            out.extend([op::LOCAL_GET, PIECE_NOW, op::I32_SUB]);
        }
        out.extend([op::LOCAL_GET, PIECE_NOW]);
        self.move_bytes(&COPY, &mut out);
        again(&mut out);
        out.push(op::ELSE);
        out.extend([op::LOOP, op::VOID]);
        out.extend_from_slice(checkpoint);
        self.piece(&mut out);
        out.extend([op::LOCAL_GET, TO, op::LOCAL_GET, FROM]);
        out.extend([op::LOCAL_GET, PIECE_NOW]);
        self.move_bytes(&COPY, &mut out);
        step(TO, op::I32_ADD, &mut out);
        step(FROM, op::I32_ADD, &mut out);
        again(&mut out);
        out.extend([op::END, op::END]);
        out
    }
}

fn operands(out: &mut Vec<u8>) {
    for local in [TO, VALUE, LENGTH] {
        out.extend([op::LOCAL_GET, local]);
    }
}

/// Leaves a short move to the instruction. It can have no bytes at all.
fn at_once(places: &Places, instruction: &[u8], out: &mut Vec<u8>) {
    out.extend([op::LOCAL_GET, LENGTH, op::I32_CONST]);
    (UNCOUNTED as i32).encode(out);
    out.extend([op::I32_LE_U, op::IF, op::VOID]);
    operands(out);
    places.move_bytes(instruction, out);
    out.extend([op::RETURN, op::END]);
}

/// Moves a local by the length of the piece.
fn step(local: u8, operation: u8, out: &mut Vec<u8>) {
    out.extend([op::LOCAL_GET, local, op::LOCAL_GET, PIECE_NOW, operation]);
    out.extend([op::LOCAL_SET, local]);
}

/// Takes the piece off the length, and ends the loop when nothing is left.
fn again(out: &mut Vec<u8>) {
    out.extend([op::LOCAL_GET, LENGTH, op::LOCAL_GET, PIECE_NOW, op::I32_SUB]);
    out.extend([op::LOCAL_TEE, LENGTH, op::BR_IF, 0, op::END]);
}

/// Traps, before anything is written, when the bytes from `at` on are not all in the memory. For
/// a range that wraps around the instruction itself does that, and for any other one a load of
/// its last byte.
fn refuse_outside(at: u8, instruction: &[u8], out: &mut Vec<u8>) {
    let last = [
        op::LOCAL_GET,
        at,
        op::LOCAL_GET,
        LENGTH,
        op::I32_ADD,
        op::I32_CONST,
        1,
        op::I32_SUB,
    ];
    out.extend(last);
    out.extend([op::LOCAL_GET, at, op::I32_LT_U, op::IF, op::VOID]);
    operands(out);
    out.extend_from_slice(instruction);
    out.push(op::END);
    out.extend(last);
    out.extend([op::I32_LOAD8_U, 0, 0, op::DROP]);
}
