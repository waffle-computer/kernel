//! A dead Worker may have stopped halfway through updating a copy and its twin.
//! No thread can trust the pair again until the memory has been handed back.
use super::{Maps, change_flags, turns};
use crate::jobs::running_in;
use crate::memories::{has_bit, lose_memory};
use crate::memory_groups::group_of;
use abi::layout::{MemoryObjectKind, MemoryState};
use abi::mappings::flags;
use ground::free::Table;
use ground::ids::{MemoryId, MemoryObjectId, Owner, WorkerId};
use ground::lock::{Locked, Quiet};

/// The lender of a memory can have no memory number at all. Decide for the
/// whole Worker before the first leave can close a pipe or wake a parent.
pub(crate) fn defer(locked: Locked, gone: WorkerId) -> bool {
    if !must_wait(locked.quiet(), gone) {
        return false;
    }
    // Keep running rows intact until burial, including a sibling's view of
    // Lost. The Worker might still write to a reserved memory too.
    for slot in running_in(gone) {
        lose_memory(locked, slot.row(), gone);
    }
    true
}

fn must_wait(quiet: Quiet, gone: WorkerId) -> bool {
    for slot in running_in(gone) {
        let process = slot.row().home().get().row();
        if process.pending_maps().get().is_some()
            || process
                .memory()
                .get()
                .is_some_and(|id| !id.row().maps().is(None))
        {
            return true;
        }
    }
    // An ordinary file call can already be writing a mapped part for another
    // program, even if this Worker has no mappings of its own.
    MemoryObjectId::first(MemoryObjectId::MOST).any(|part| turns::holds(quiet, gone.into(), part))
}

fn tear(locked: Locked, memory: MemoryId) {
    let torn = memory.row().torn();
    locked.set(torn, true);
    locked.confirm(torn);
}

/// Only after take_over and proof that the Worker stopped. Siblings still
/// running elsewhere keep their rows until the ordinary last-thread exit.
pub(crate) fn recover(locked: Locked, gone: WorkerId) {
    for slot in running_in(gone) {
        let process = slot.row().home().get().row();
        if let Some(memory) = process.memory().get()
            && (!memory.row().maps().is(None) || group_of(process).is_none())
        {
            tear(locked, memory);
        }
    }
    // An unmapped group can lose a member at condemn. Its private words
    // and future mappings do not depend on a copy or twin from that member.
    for id in MemoryId::first(MemoryId::MOST) {
        let row = id.row();
        if row.state().is(MemoryState::Used)
            && !row.maps().is(None)
            && has_bit(row.lost(), gone.index())
        {
            tear(locked, id);
        }
    }
    locked.savepoint();

    let owner = Owner::from(gone);
    for id in MemoryObjectId::first(MemoryObjectId::MOST) {
        if !id.row().kind().is(MemoryObjectKind::Part) {
            continue;
        }
        let released = turns::release(locked.quiet(), owner, id);
        let word = turns::known(id, owner);
        let bit = 1u32.wrapping_shl(owner.index());
        if word.get() & bit == 0 {
            continue;
        }
        // The Worker could have cleared Busy and died before notifying.
        if !released && id.part().busy().load() == turns::FREE {
            id.part().busy().notify(u32::MAX);
        }
        locked.set(word, word.get() & !bit);
    }
    locked.savepoint();
}

/// An exchange threw, but its Worker and all its other programs live on.
/// Busy never spans a suspension, so the caller owns any Busy of this Worker.
pub(super) fn interrupted(locked: Locked, memory: MemoryId) {
    tear(locked, memory);
    locked.savepoint();
    for id in MemoryObjectId::first(MemoryObjectId::MOST) {
        turns::release(locked.quiet(), locked.worker(), id);
    }
}

/// The borrower has stopped. The lender will refill every invalidated copy
/// from home before reentering its program. Keep the twins and write rights.
pub(crate) fn restore(locked: Locked, memory: MemoryId) {
    let row = memory.row();
    if !row.torn().load() {
        return;
    }
    for id in Maps::all(memory) {
        let bits = id.row().flags().load() & (flags::MAY_WRITE | flags::WRITE | flags::LAST);
        change_flags(locked, id, bits);
    }
    for count in [row.in_turn(), row.in_next()] {
        locked.set(count, 0);
        locked.confirm(count);
    }
    locked.set(row.torn(), false);
    locked.confirm(row.torn());
}
