//! The two counters for a sleep-capable image. Main and its companions use the
//! same instruction sequences, with global accesses lowered by the emitter.

use wasm_encoder::Instruction::{self, *};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Pair {
    pub need: u32,
    pub frames: u32,
}

impl Pair {
    pub fn at(first: u32) -> Self {
        Self {
            need: first,
            frames: first + 1,
        }
    }

    pub fn nested(self, depth: usize) -> Self {
        Self::at(self.need + 2 * depth as u32)
    }

    pub fn indices(self) -> [u32; 2] {
        [self.need, self.frames]
    }

    pub fn save(self, locals: Self) -> [Instruction<'static>; 4] {
        [
            GlobalGet(self.need),
            LocalSet(locals.need),
            GlobalGet(self.frames),
            LocalSet(locals.frames),
        ]
    }

    pub fn restore(self, locals: Self) -> [Instruction<'static>; 4] {
        [
            LocalGet(locals.need),
            GlobalSet(self.need),
            LocalGet(locals.frames),
            GlobalSet(self.frames),
        ]
    }

    pub fn enter(self, previous: Self, bytes: u32) -> impl Iterator<Item = Instruction<'static>> {
        self.save(previous)
            .into_iter()
            .chain(advance(self.need, previous.need, bytes))
            .chain(advance(self.frames, previous.frames, 1))
    }
}

/// Unsigned saturating add. A saturated path stays ineligible until return
/// restores a smaller saved value, including when the frame was rewound.
fn advance(global: u32, local: u32, increment: u32) -> [Instruction<'static>; 9] {
    [
        I32Const(u32::MAX as i32),
        LocalGet(local),
        I32Const(increment as i32),
        I32Add,
        LocalGet(local),
        I32Const((u32::MAX - increment) as i32),
        I32GtU,
        Select,
        GlobalSet(global),
    ]
}
