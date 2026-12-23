//! Capture accounting for closure calls and exceptional returns.

use super::{Emitter, Label, Temps};
use crate::capture::Pair;
use crate::ir::{FunctionIr, catch_label};
use crate::runtime::RuntimeError;
use alloc::vec;
use alloc::vec::Vec;
use wasm_encoder::{BlockType, Instruction};
use wasmparser::{Catch, Operator, ValType};

pub(super) struct Tracking {
    pub(super) globals: Pair,
    pub(super) previous: Pair,
    /// Per node: the locals that hold a tracked `try_table`'s snapshot.
    tries: Vec<Option<Pair>>,
}

impl Tracking {
    /// One call can be outstanding in a frame. Catch snapshots must also
    /// coexist across nested tries, but disjoint site ranges reuse a pair.
    pub(super) fn plan(ir: &FunctionIr<'_>, globals: Pair, temps: &mut Temps) -> Self {
        let previous = Pair::at(temps.base);
        let mut tries = vec![None; ir.nodes.len()];
        let mut ends = Vec::new();
        let mut pairs = 1;
        for (index, node) in ir.nodes.iter().enumerate() {
            let Some(open) = node.open.filter(|_| node.has_site) else {
                continue;
            };
            let Operator::TryTable { try_table } = &ir.ops[open as usize] else {
                continue;
            };
            if try_table.catches.is_empty() {
                continue;
            }
            while ends.last().is_some_and(|&end| end <= node.first_site) {
                ends.pop();
            }
            ends.push(node.first_site + node.sites);
            tries[index] = Some(previous.nested(ends.len()));
            pairs = pairs.max(ends.len() + 1);
        }
        temps.types.resize(pairs * 2, ValType::I32);
        Self {
            globals,
            previous,
            tries,
        }
    }

    /// These values are live by construction, independently of guest liveness.
    /// Both main and the companion require them before compact union selection.
    pub(super) fn save_locals(&self, ir: &FunctionIr<'_>, outer: &mut [Vec<u32>]) {
        for saved in outer.iter_mut() {
            saved.extend(self.previous.indices());
        }
        for (node, pair) in ir.nodes.iter().zip(&self.tries) {
            let Some(pair) = pair else {
                continue;
            };
            let range = node.first_site..node.first_site + node.sites;
            for site in range {
                outer[site as usize].extend(pair.indices());
            }
        }
    }
}

impl<'e> Emitter<'e, '_> {
    pub(super) fn track(
        &mut self,
        code: impl IntoIterator<Item = Instruction<'static>>,
    ) -> Result<(), RuntimeError> {
        for instruction in code {
            match instruction {
                Instruction::GlobalGet(index) => self.emit_global_get(index)?,
                Instruction::GlobalSet(index) => self.emit_global_set(index)?,
                other => self.ins(other),
            }
        }
        Ok(())
    }

    pub(super) fn tracked_try(&self, node: u32) -> Option<(Pair, Pair, &'e [Catch])> {
        let tracking = self.plan.tracking.as_ref()?;
        let locals = tracking.tries[node as usize]?;
        let open = self.ir.nodes[node as usize].open?;
        let Operator::TryTable { try_table } = &self.ir.ops[open as usize] else {
            return None;
        };
        Some((tracking.globals, locals, &try_table.catches))
    }

    /// The outer block carries normal results past the handlers. A catch
    /// branches to its own block with exactly the destination's payload.
    pub(super) fn open_catches(
        &mut self,
        node: u32,
        stack: &[(u32, u32, usize, bool)],
    ) -> Result<(), RuntimeError> {
        let Some((globals, locals, catches)) = self.tracked_try(node) else {
            return Ok(());
        };
        // On a rewind the image holds leaf counts. The restored frame already
        // has the snapshot from its original entry into this try.
        if self.copy {
            self.emit_mode()?;
            self.ins(Instruction::I32Eqz);
            self.ins(Instruction::If(BlockType::Empty));
        }
        self.track(globals.save(locals))?;
        if self.copy {
            self.ins(Instruction::End);
        }
        let ir = self.ir;
        let data = &ir.nodes[node as usize];
        let params = if self.copy { &[][..] } else { &data.params };
        let done = self.block_type(params, &data.results)?;
        self.open(done, Label::Trampoline);
        for &catch in catches.iter().rev() {
            let target = self.branch_target(catch_label(catch), stack);
            let ty = self.block_type(params, &ir.nodes[target as usize].results)?;
            self.open(ty, Label::Trampoline);
        }
        Ok(())
    }

    pub(super) fn close_catches(
        &mut self,
        node: u32,
        stack: &[(u32, u32, usize, bool)],
    ) -> Result<(), RuntimeError> {
        let Some((globals, locals, catches)) = self.tracked_try(node) else {
            return Ok(());
        };
        self.ins(Instruction::Br(catches.len() as u32));
        for &catch in catches {
            self.close();
            self.track(globals.restore(locals))?;
            self.ins(Instruction::Br(
                self.branch_depth(catch_label(catch), stack),
            ));
        }
        self.close();
        Ok(())
    }
}
