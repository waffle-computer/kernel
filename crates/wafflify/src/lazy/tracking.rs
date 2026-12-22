//! Recover guest control flow from a tracked normal body. The marker pass
//! has already identified the site calls. Check the counter arithmetic against
//! the actual layout of each site, then remove only the generated operations.

use super::{ClosureEntry, LazyError, RewindMap};
use crate::capture::Pair;
use alloc::vec;
use alloc::vec::Vec;
use wasm_encoder::{Catch, Encode, Instruction};

type Op<'a> = (Instruction<'a>, bool);

pub(super) fn strip<'a>(
    ops: Vec<Op<'a>>,
    globals: Pair,
    map: &RewindMap,
    entry: &ClosureEntry,
) -> Result<Vec<Op<'a>>, LazyError> {
    let indirect = ops
        .iter()
        .any(|(op, site)| *site && matches!(op, Instruction::CallIndirect { .. }));
    // The site selector and, for indirect calls, the table index precede
    // the first pair. Both are reconstructed by plan_structural.
    // The untrusted map is read before validation of the reconstructed
    // guest body. Every pair consumes at least two instructions in the
    // stream, so even the deepest snapshot must fit this index range.
    let first = u64::from(entry.orig_local_count) + 1 + u64::from(indirect);
    if first + ops.len() as u64 + 1 > u64::from(u32::MAX) {
        return Err(LazyError::new("capture local index overflow"));
    }
    let previous = Pair::at(first as u32);
    let mut body = Body {
        ops: Vec::with_capacity(ops.len()),
        labels: vec![Some(0)],
        depth: 1,
        tries: Vec::new(),
        site: 0,
        untracked_catch: None,
    };
    let mut input = ops.into_iter().peekable();
    let mut matcher = Matcher::default();
    while let Some((op, marked)) = input.next() {
        if marked {
            return Err(LazyError::new("missing capture counter update"));
        }
        if !matches!(op, Instruction::GlobalGet(index) if index == globals.need) {
            body.guest(op, &mut input, globals, &mut matcher)?;
            continue;
        }
        let is_call = matches!(input.peek(), Some((Instruction::LocalSet(index), false)) if *index == previous.need);
        if !is_call {
            let locals = previous.nested(body.tries.len() + 1);
            matcher.expect(&mut input, globals.save(locals).into_iter().skip(1))?;
            body.open_try(&mut input, locals)?;
            continue;
        }
        if body.untracked_catch.is_some() {
            return Err(LazyError::new("missing tracked catch around site"));
        }
        let layout = entry
            .layout_for_site(body.site)
            .ok_or_else(|| LazyError::new("unexpected tracked call"))?;
        let bytes = map.layouts[layout as usize].record_bytes;
        matcher.expect(&mut input, globals.enter(previous, bytes).skip(1))?;
        let Some((call, true)) = input.next() else {
            return Err(LazyError::new(
                "capture counter update does not precede site",
            ));
        };
        matcher.expect(&mut input, globals.restore(previous))?;
        body.ops.push((call, true));
        body.site += 1;
    }
    if body.site != entry.site_count || !body.tries.is_empty() || body.depth != 0 {
        return Err(LazyError::new("incomplete capture tracking"));
    }
    Ok(body.ops)
}

type Input<'a> = core::iter::Peekable<alloc::vec::IntoIter<Op<'a>>>;

/// Compare re-encoded instructions, sharing the emitter's exact sequences
/// without depending on the original width of LEB operands.
#[derive(Default)]
struct Matcher {
    actual: Vec<u8>,
    expected: Vec<u8>,
}

impl Matcher {
    fn expect(
        &mut self,
        input: &mut Input<'_>,
        expected: impl IntoIterator<Item = Instruction<'static>>,
    ) -> Result<(), LazyError> {
        self.actual.clear();
        self.expected.clear();
        for instruction in expected {
            let Some((actual, false)) = input.next() else {
                return Err(LazyError::new("truncated capture tracking"));
            };
            actual.encode(&mut self.actual);
            instruction.encode(&mut self.expected);
        }
        if self.actual != self.expected {
            return Err(LazyError::new(
                "capture tracking disagrees with layout or locals",
            ));
        }
        Ok(())
    }
}

struct TrackedTry {
    position: usize,
    depth: u32,
    locals: Pair,
    first_site: u32,
}

struct Body<'a> {
    ops: Vec<Op<'a>>,
    /// For each open label, the corresponding guest nesting level. The
    /// normal-result bypass and the catch trampolines have no guest label.
    labels: Vec<Option<u32>>,
    depth: u32,
    tries: Vec<TrackedTry>,
    site: u32,
    /// Outermost try with unwrapped catches. Its body must be site-free.
    untracked_catch: Option<u32>,
}

impl<'a> Body<'a> {
    fn open(&mut self) {
        self.labels.push(Some(self.depth));
        self.depth += 1;
    }

    fn open_try(&mut self, input: &mut Input<'a>, locals: Pair) -> Result<(), LazyError> {
        let base = self.labels.len();
        while matches!(input.peek(), Some((Instruction::Block(_), false))) {
            input.next();
            self.labels.push(None);
        }
        let Some((Instruction::TryTable(ty, mut catches), false)) = input.next() else {
            return Err(LazyError::new("missing tracked try_table"));
        };
        if catches.is_empty() || self.labels.len() - base != catches.len() + 1 {
            return Err(LazyError::new("wrong capture trampoline count"));
        }
        for (index, catch) in catches.to_mut().iter_mut().enumerate() {
            if *label(catch) != index as u32 {
                return Err(LazyError::new("wrong capture trampoline target"));
            }
        }
        self.open();
        self.tries.push(TrackedTry {
            position: self.ops.len(),
            depth: self.depth,
            locals,
            first_site: self.site,
        });
        self.ops.push((Instruction::TryTable(ty, catches), false));
        Ok(())
    }

    fn close_try(
        &mut self,
        input: &mut Input<'a>,
        globals: Pair,
        matcher: &mut Matcher,
    ) -> Result<(), LazyError> {
        let Some(handler) = self.tries.pop_if(|handler| handler.depth == self.depth + 1) else {
            return Ok(());
        };
        if self.site == handler.first_site {
            return Err(LazyError::new("tracked try without a site"));
        }
        let (Instruction::TryTable(_, catches), _) = &mut self.ops[handler.position] else {
            return Err(LazyError::new("missing tracked try_table opener"));
        };
        matcher.expect(input, [Instruction::Br(catches.len() as u32)])?;
        for catch in catches.to_mut() {
            matcher.expect(
                input,
                [Instruction::End]
                    .into_iter()
                    .chain(globals.restore(handler.locals)),
            )?;
            self.labels.pop();
            let Some((Instruction::Br(target), false)) = input.next() else {
                return Err(LazyError::new("missing branch to catch target"));
            };
            *label(catch) = depth_of(&self.labels, self.depth, target)?;
        }
        self.labels.pop();
        matcher.expect(input, [Instruction::End])
    }

    fn open_guest_try(&mut self, catches: &mut [Catch]) -> Result<(), LazyError> {
        for catch in catches.iter_mut() {
            let target = label(catch);
            *target = depth_of(&self.labels, self.depth, *target)?;
        }
        self.open();
        if !catches.is_empty() {
            self.untracked_catch.get_or_insert(self.depth);
        }
        Ok(())
    }

    fn remap_table(&self, targets: &mut [u32], default: &mut u32) -> Result<(), LazyError> {
        for target in targets.iter_mut().chain([default]) {
            *target = depth_of(&self.labels, self.depth, *target)?;
        }
        Ok(())
    }

    fn guest(
        &mut self,
        mut op: Instruction<'a>,
        input: &mut Input<'a>,
        globals: Pair,
        matcher: &mut Matcher,
    ) -> Result<(), LazyError> {
        use Instruction::*;
        match &mut op {
            Block(_) | Loop(_) | If(_) => self.open(),
            TryTable(_, catches) => self.open_guest_try(catches.to_mut())?,
            End => {
                self.depth = self
                    .depth
                    .checked_sub(1)
                    .ok_or_else(|| LazyError::new("unmatched end"))?;
                self.labels.pop();
                self.untracked_catch.take_if(|depth| *depth > self.depth);
                self.close_try(input, globals, matcher)?;
            }
            Br(depth) | BrIf(depth) => *depth = depth_of(&self.labels, self.depth, *depth)?,
            BrTable(depths, default) => self.remap_table(depths.to_mut(), default)?,
            GlobalGet(idx) | GlobalSet(idx) if globals.indices().contains(idx) => {
                return Err(LazyError::new("unexpected access to capture counter"));
            }
            _ => {}
        }
        self.ops.push((op, false));
        Ok(())
    }
}

fn depth_of(labels: &[Option<u32>], depth: u32, label: u32) -> Result<u32, LazyError> {
    let target = labels
        .iter()
        .rev()
        .nth(label as usize)
        .copied()
        .flatten()
        .ok_or_else(|| LazyError::new("branch targets missing or synthetic label"))?;
    Ok(depth - target - 1)
}

fn label(catch: &mut Catch) -> &mut u32 {
    match catch {
        Catch::One { label, .. }
        | Catch::OneRef { label, .. }
        | Catch::All { label }
        | Catch::AllRef { label } => label,
    }
}
