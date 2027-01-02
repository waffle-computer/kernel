//! What instrumentation adds to a body, instruction by instruction, so a pass that runs before it
//! can size its bodies as the engine finally sees them. Instrumentation is local and
//! deterministic ([`super::code`]): a checkpoint after each `loop` header and at the entry of
//! some bodies, and function indices shifted past what the pass adds. Everything else it copies
//! byte for byte, except supervised waits, fills and copies. The appended wrappers of the waits
//! have no index until outlining finishes, so count the call index at its widest, as for a call to
//! an outlined region, and so the type of a long move. Which bodies get a checkpoint at their
//! entry is known only once all are written, so each is counted with one.

use super::bulk::{Helper, Length};
use super::{InterruptOptions, Policy, bulk, code, notes};
use alloc::vec::Vec;
use wasm_encoder::Instruction;

const FILL_BYTES: usize = 3;
const COPY_BYTES: usize = 4;

/// What instrumentation adds to each body of one module.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Growth {
    /// Bytes of the countdown checkpoint after each `loop` header.
    pub checkpoint: u32,
    /// Bytes added at each body's entry.
    pub entry: u32,
    pub start_gate: u32,
    /// The module's imported functions: their indices stay, every other index moves past the
    /// added functions.
    pub imported_functions: u32,
    pub added_functions: u32,
    /// The index of the first helper.
    pub helpers: u32,
    /// What the instruction before says of the length of a move.
    said: Option<Length>,
    noted: bool,
}

impl Growth {
    /// What `options` adds to the bodies of a module with `globals` globals and
    /// `imported_functions` imported functions, none of them its start function, which
    /// instrumentation gates. The countdown global comes after every global the module has.
    pub fn of(options: &InterruptOptions, globals: u32, imported_functions: u32) -> Growth {
        let noted = options.store_notes.is_some();
        let countdown = globals + u32::from(noted) * notes::GLOBALS;
        let added = options.profile.added_imports() + u32::from(noted);
        let checkpoint = code::checkpoint(countdown, imported_functions, options.interval).len();
        let start_gate = code::host_check(imported_functions).len() as u32;
        let entry = match options.policy {
            Policy::Circles | Policy::Countdown => checkpoint as u32,
            Policy::Entry => start_gate,
        };
        Growth {
            checkpoint: checkpoint as u32,
            entry,
            start_gate,
            imported_functions,
            // The exact set of atomic wrappers is known only after the transform.
            added_functions: added + bulk::helpers(true) + u32::from(noted) * notes::MAX_HELPERS,
            helpers: imported_functions + added,
            noted,
            said: None,
        }
    }

    /// The bytes instrumentation adds to `instruction`, written as the shortest encoding. It
    /// comes right after the one this was called with before.
    pub fn instruction(&mut self, instruction: &Instruction<'_>, widest: &mut u32) -> usize {
        let length = self.said.take();
        self.said = match instruction {
            Instruction::I32Const(value) => Some(Length::Constant(*value as u32)),
            Instruction::LocalGet(local) | Instruction::LocalTee(local) => {
                Some(Length::Local(*local))
            }
            _ => None,
        };
        let extra = if self.noted {
            notes::growth(instruction)
        } else {
            0
        };
        extra
            + match instruction {
                Instruction::Loop(_) => self.checkpoint as usize,
                Instruction::MemoryAtomicWait32(arg) | Instruction::MemoryAtomicWait64(arg) => {
                    // wait prefix, opcode, alignment and unsigned offset become
                    // i32.const, signed offset, call and a not-yet-placed wrapper.
                    *widest += 1;
                    let offset = arg.offset as u32;
                    let signed = offset as i32;
                    let significant = if signed < 0 { !offset } else { offset };
                    let signed_bytes = (33 - significant.leading_zeros()).div_ceil(7) as usize;
                    2 + signed_bytes + crate::emit::CALL_INDEX_BYTES - (3 + index_bytes(offset))
                }
                Instruction::MemoryFill(_) => self.moves(Helper::Fill, FILL_BYTES, length, widest),
                Instruction::MemoryCopy { .. } => {
                    self.moves(Helper::Copy, COPY_BYTES, length, widest)
                }
                Instruction::Call(function)
                | Instruction::ReturnCall(function)
                | Instruction::RefFunc(function) => {
                    index_bytes(self.shifted(*function)) - index_bytes(*function)
                }
                _ => 0,
            }
    }

    /// What a fill or a copy of so many `bytes` grows by.
    fn moves(
        &self,
        helper: Helper,
        bytes: usize,
        length: Option<Length>,
        widest: &mut u32,
    ) -> usize {
        let call = 1 + index_bytes(self.helpers + helper as u32);
        match length {
            Some(Length::Constant(length)) if length <= helper.uncounted() => 0,
            Some(Length::Local(local)) => {
                *widest += 1;
                let mut opening = Vec::new();
                bulk::if_long(local, 0, &mut opening);
                // The type's index at its widest instead of in one byte, and `else` and `end`.
                opening.len() - 1 + crate::emit::CALL_INDEX_BYTES + call + 2
            }
            _ => call.saturating_sub(bytes),
        }
    }

    fn shifted(&self, function: u32) -> u32 {
        code::shifted(function, self.imported_functions, self.added_functions)
    }
}

/// Bytes of `index`'s shortest LEB128 encoding.
fn index_bytes(index: u32) -> usize {
    (32 - index.leading_zeros()).max(1).div_ceil(7) as usize
}

#[cfg(test)]
mod tests {
    use super::{Growth, index_bytes};
    use crate::interrupt::{InterruptOptions, Policy};
    use wasm_encoder::{BlockType, Instruction};

    #[test]
    fn index_bytes_change_at_each_seven_bits() {
        for (index, bytes) in [(0, 1), (127, 1), (128, 2), (16_383, 2), (16_384, 3)] {
            assert_eq!(index_bytes(index), bytes, "{index}");
        }
        assert_eq!(index_bytes(u32::MAX), 5);
    }

    /// An index grows only where the shift carries it across a width, and an import's never.
    #[test]
    fn indices_grow_where_the_shift_crosses_a_width() {
        let mut growth = Growth::of(&InterruptOptions::default(), 3, 10);
        assert_eq!(growth.added_functions, 5);
        assert_eq!(growth.instruction(&Instruction::Call(122), &mut 0), 0);
        assert_eq!(growth.instruction(&Instruction::Call(123), &mut 0), 1);
        assert_eq!(
            growth.instruction(&Instruction::ReturnCall(16_383), &mut 0),
            1
        );
        assert_eq!(growth.instruction(&Instruction::RefFunc(128), &mut 0), 0);
        let mut imports = Growth::of(&InterruptOptions::default(), 3, 200);
        assert_eq!(imports.instruction(&Instruction::Call(127), &mut 0), 0);
        assert_eq!(imports.instruction(&Instruction::Call(200), &mut 0), 0);
    }

    /// A fill of any length is as long as a call of a helper whose index takes two bytes.
    #[test]
    fn a_fill_grows_where_its_helper_needs_a_third_byte() {
        for (imported, bytes) in [(0, 0), (200, 0), (16_383, 1)] {
            let mut growth = Growth::of(&InterruptOptions::default(), 3, imported);
            let fill = growth.instruction(&Instruction::MemoryFill(0), &mut 0);
            assert_eq!(fill, bytes, "{imported}");
        }
    }

    /// With its length in a local it stays, behind a test. A short constant one stays alone.
    #[test]
    fn a_fill_grows_by_the_test_of_its_length() {
        let mut growth = Growth::of(&InterruptOptions::default(), 3, 200);
        let mut after = |before: Instruction<'_>| {
            let mut widest = 0;
            growth.instruction(&before, &mut widest);
            let fill = growth.instruction(&Instruction::MemoryFill(0), &mut widest);
            (fill, widest)
        };
        // local.get, i32.const, i32.gt_u, if with the widest type, call, else and end.
        assert_eq!(after(Instruction::LocalGet(1)), (2 + 3 + 1 + 6 + 3 + 2, 1));
        assert_eq!(
            after(Instruction::LocalTee(128)),
            (3 + 3 + 1 + 6 + 3 + 2, 1)
        );
        assert_eq!(after(Instruction::I32Const(1024)), (0, 0));
        assert_eq!(after(Instruction::I32Const(-1)), (0, 0));
        assert_eq!(after(Instruction::Drop), (0, 0));
    }

    /// The checkpoint's countdown global widens at 128 globals; the entry is the checkpoint, or
    /// the host check under the entry policy.
    #[test]
    fn checkpoints_widen_with_the_countdown_global() {
        let mut narrow = Growth::of(&InterruptOptions::default(), 127, 0);
        let wide = Growth::of(&InterruptOptions::default(), 128, 0);
        assert_eq!(wide.checkpoint, narrow.checkpoint + 4);
        assert_eq!(narrow.entry, narrow.checkpoint);
        assert_eq!(
            narrow.instruction(&Instruction::Loop(BlockType::Empty), &mut 0),
            24
        );
        let entry = InterruptOptions {
            policy: Policy::Entry,
            ..InterruptOptions::default()
        };
        assert_eq!(Growth::of(&entry, 127, 0).entry, 6);
    }
}
