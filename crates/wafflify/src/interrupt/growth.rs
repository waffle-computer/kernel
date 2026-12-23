//! What instrumentation adds to a body, instruction by instruction, so a pass that runs before it
//! can size its bodies as the engine finally sees them. Instrumentation is local and
//! deterministic ([`super::code`]): a checkpoint after each `loop` header and at the entry of
//! some bodies, and function indices shifted past what the pass adds. Everything else it copies
//! byte for byte, except supervised waits and fills. The appended wrappers of the waits have no
//! index until outlining finishes, so count the call index at its widest, as for a call to an
//! outlined region. Which bodies get a checkpoint at their entry is known only once all are
//! written, so each is counted with one.

use super::bulk::Helper;
use super::{InterruptOptions, Policy, bulk, code};
use wasm_encoder::Instruction;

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
}

impl Growth {
    /// What `options` adds to the bodies of a module with `globals` globals and
    /// `imported_functions` imported functions, none of them its start function, which
    /// instrumentation gates. The countdown global comes after every global the module has.
    pub fn of(options: &InterruptOptions, globals: u32, imported_functions: u32) -> Growth {
        let checkpoint = code::checkpoint(globals, imported_functions, options.interval).len();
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
            added_functions: options.profile.added_imports() + bulk::helpers(true),
            helpers: imported_functions + options.profile.added_imports(),
        }
    }

    /// The bytes instrumentation adds to `instruction`, written as the shortest encoding.
    pub fn instruction(&self, instruction: &Instruction<'_>, widest: &mut u32) -> usize {
        match instruction {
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
            // Three bytes become a call.
            Instruction::MemoryFill(_) => {
                (1 + index_bytes(self.helpers + Helper::Fill as u32)).saturating_sub(3)
            }
            Instruction::Call(function)
            | Instruction::ReturnCall(function)
            | Instruction::RefFunc(function) => {
                index_bytes(self.shifted(*function)) - index_bytes(*function)
            }
            _ => 0,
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
        let growth = Growth::of(&InterruptOptions::default(), 3, 10);
        assert_eq!(growth.added_functions, 7);
        assert_eq!(growth.instruction(&Instruction::Call(120), &mut 0), 0);
        assert_eq!(growth.instruction(&Instruction::Call(121), &mut 0), 1);
        assert_eq!(
            growth.instruction(&Instruction::ReturnCall(16_383), &mut 0),
            1
        );
        assert_eq!(growth.instruction(&Instruction::RefFunc(128), &mut 0), 0);
        let imports = Growth::of(&InterruptOptions::default(), 3, 200);
        assert_eq!(imports.instruction(&Instruction::Call(127), &mut 0), 0);
        assert_eq!(imports.instruction(&Instruction::Call(200), &mut 0), 0);
    }

    /// A fill is as long as a call of a helper whose index takes two bytes.
    #[test]
    fn a_fill_grows_where_its_helper_needs_a_third_byte() {
        for (imported, bytes) in [(0, 0), (200, 0), (16_383, 1)] {
            let growth = Growth::of(&InterruptOptions::default(), 3, imported);
            let fill = growth.instruction(&Instruction::MemoryFill(0), &mut 0);
            assert_eq!(fill, bytes, "{imported}");
        }
    }

    /// The checkpoint's countdown global widens at 128 globals; the entry is the checkpoint, or
    /// the host check under the entry policy.
    #[test]
    fn checkpoints_widen_with_the_countdown_global() {
        let narrow = Growth::of(&InterruptOptions::default(), 127, 0);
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
