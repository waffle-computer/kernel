//! No checkpoint may separate a note from its store. Even a 4 GiB memory.init has a
//! finite bound, so emit an acyclic tree, eight groups per level, six levels at most.
//! Every group stops at the last touched piece. Short moves take the first branch only.
use super::{Notes, PIECE_SHIFT};
use wasm_encoder::{BlockType, Function, Instruction::*, ValType::I32};

const FANOUT: i32 = 8;
const LEVELS: u32 = 6;
pub(super) const HELPERS: u32 = LEVELS + 1;
const _: () = assert!(FANOUT.pow(LEVELS) == 1 << (32 - PIECE_SHIFT));

impl Notes {
    pub(super) fn ranges(&mut self) {
        const FIRST: u32 = 3;
        const LAST: u32 = 4;
        let mut f = Function::new([(2, I32)]);
        // Keep dest, value/source and size on the stack for the real instruction.
        for arg in 0..3 {
            f.instruction(&LocalGet(arg));
        }
        f.instruction(&LocalGet(2))
            .instruction(&If(BlockType::Empty));
        f.instruction(&LocalGet(0))
            .instruction(&I32Const(PIECE_SHIFT))
            .instruction(&I32ShrU)
            .instruction(&LocalTee(FIRST));
        self.note(&mut f);
        f.instruction(&LocalGet(0))
            .instruction(&LocalGet(2))
            .instruction(&I32Add)
            .instruction(&I32Const(1))
            .instruction(&I32Sub)
            .instruction(&I32Const(PIECE_SHIFT))
            .instruction(&I32ShrU)
            .instruction(&LocalTee(LAST))
            .instruction(&LocalGet(FIRST))
            .instruction(&I32GtU)
            .instruction(&If(BlockType::Empty))
            .instruction(&LocalGet(FIRST))
            .instruction(&I32Const(1))
            .instruction(&I32Add)
            .instruction(&LocalGet(LAST))
            .instruction(&Call(self.range + LEVELS))
            .instruction(&End)
            .instruction(&End);
        self.helper(&[I32; 3], &[I32; 3], f);
        for level in 0..LEVELS {
            self.group(level);
        }
    }

    fn group(&mut self, level: u32) {
        let mut f = Function::new([]);
        for i in 0..FANOUT {
            if i != 0 {
                f.instruction(&LocalGet(0))
                    .instruction(&I32Const(FANOUT.pow(level)))
                    .instruction(&I32Add)
                    .instruction(&LocalTee(0))
                    .instruction(&LocalGet(1))
                    .instruction(&I32GtU)
                    .instruction(&If(BlockType::Empty))
                    .instruction(&Return)
                    .instruction(&End);
            }
            f.instruction(&LocalGet(0));
            if level == 0 {
                self.note(&mut f);
                continue;
            }
            f.instruction(&LocalGet(1))
                .instruction(&Call(self.range + level));
        }
        self.helper(&[I32; 2], &[], f);
    }
}
