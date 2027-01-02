//! Detach at the last thread, before closing files can publish the end.
//! A child returning a loan instead leaves the memory and its copies together.
use super::{drop_map, recovery, turns};
use crate::memory_groups::group_of;
use ground::free::Table;
use ground::ids::{MemoryId, MemoryMapId, Slot};
use ground::lock::Locked;
use ground::tables::processes::Process;

/// Neither a pending list nor a borrowed memory is part of the reservation.
/// In particular a failed send may still turn into a loan.
pub(crate) fn pass(locked: Locked, from: Slot, to: Slot) {
    let source = from.row();
    let target = to.row();
    if let Some(first) = target.pending_maps().get() {
        release(locked, first);
    }
    let resident = source.memory().get();
    if let Some(first) = source.pending_maps().get() {
        locked.set(target.pending_maps(), Some(first));
    } else {
        locked.set(target.memory(), resident);
        // Whoever has the memory goes on where the other one was in it.
        if let Some(side) = source.in_turn().get()
            && !target.in_turn().is(side)
        {
            locked.set(target.in_turn(), side);
        }
    }
    turns::forget(locked, source);
    locked.set(source.memory(), None);
    if target.parent().is(Some(from)) || !target.kill().is(None) {
        return;
    }
    if let Some(memory) = resident {
        recovery::restore(locked, target, memory);
    }
}

/// The old program cannot store again. Keep the turn, including wrapped
/// zero, so that stale notes cannot be mistaken for a fresh turn on reuse.
pub(crate) fn detach(locked: Locked, process: &Process) {
    if let Some(first) = process.pending_maps().get() {
        release(locked, first);
        locked.set(process.pending_maps(), None);
        return;
    }
    let Some(memory) = process.memory().get() else {
        return;
    };
    if group_of(process).is_none() {
        turns::forget(locked, process);
        detach_memory(locked, memory);
    }
}

/// A group can still have other members and outstanding runners. Its last
/// owner calls this when the memory can actually be reused.
pub(crate) fn detach_memory(locked: Locked, memory: MemoryId) {
    let row = memory.row();
    if let Some(first) = row.maps().get() {
        release(locked, first);
    }
    locked.set(row.notes(), 0);
    locked.set(row.in_turn(), 0);
    locked.set(row.in_next(), 0);
    locked.set(row.torn(), false);
    locked.confirm(row.in_turn());
    locked.confirm(row.in_next());
    locked.confirm(row.torn());
}

fn release(locked: Locked, first: MemoryMapId) {
    let mut next = Some(first);
    for _ in 0..MemoryMapId::MOST {
        let Some(id) = next else { break };
        next = id.row().next_of_memory().get();
        drop_map(locked, id);
    }
    // The page sweeps even if the last owner died before it got an instance.
    locked.wake_system();
}
