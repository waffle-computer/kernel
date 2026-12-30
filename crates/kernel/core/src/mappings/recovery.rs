//! A dead Worker may have stopped halfway through updating a copy and its twin.
//! No thread can trust the pair again until the memory has been handed back.
use super::{Maps, change_flags, turns};
use crate::jobs::running_in;
use crate::memories::{has_bit, lose_memory};
use crate::memory_groups::group_of;
use abi::layout::MemoryObjectKind;
use abi::mappings::flags;
use ground::free::Table;
use ground::ids::{MemoryId, MemoryObjectId, Owner, Slot, WorkerId};
use ground::lock::{Locked, Quiet};
use ground::tables::memory_groups::Loss;
use ground::tables::processes::Process;

/// The lender of a memory can have no memory number at all. Decide for the
/// whole Worker before the first leave can close a pipe or wake a parent.
pub(crate) fn defer(locked: Locked, gone: WorkerId) -> bool {
    if !must_wait(locked.quiet(), gone) {
        return false;
    }
    // Keep running rows intact until burial, including a sibling's view of
    // Lost. The Worker might still write to a reserved memory too.
    for slot in lost_in(gone) {
        lose(locked, slot.row(), gone);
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

/// The first call that says that this Worker is lost also says what becomes of
/// a group: only a copy that is there now can be half done. A member that
/// unmaps later, or maps first, changes nothing about that.
fn lose(locked: Locked, thread: &Process, gone: WorkerId) {
    let process = thread.home().get().row();
    let mapped = process.memory().get().filter(|memory| {
        let row = memory.row();
        !row.maps().is(None) && !has_bit(row.lost(), gone.index())
    });
    lose_memory(locked, thread, gone);
    if let Some(memory) = mapped
        && group_of(process).is_some()
    {
        tear(locked, memory);
    }
}

/// Those that the Worker may have left with a copy half done, whether it was
/// told to stop or not.
fn lost_in(gone: WorkerId) -> impl Iterator<Item = Slot> {
    running_in(gone).filter(|slot| !is_left_to_runner(slot.row()))
}

/// Its end was cut short here, whichever Worker it ran in before. An end comes
/// after the last exchange, and a runner never writes a copy itself. So there
/// is nothing to tear, and what the runner holds stays until that is gone.
fn is_left_to_runner(row: &Process) -> bool {
    !row.lost_at().is(Loss::NONE) && !row.runner().is(None)
}

fn tear(locked: Locked, memory: MemoryId) {
    let torn = memory.row().torn();
    locked.set(torn, true);
    locked.confirm(torn);
}

/// Only after take_over and proof that the Worker stopped. Siblings still
/// running elsewhere keep their rows until the ordinary last-thread exit. A
/// Worker that died by itself is lost from here on, before anything else is
/// committed: if the page has to begin anew, no first mapping came between.
pub(crate) fn recover(locked: Locked, gone: WorkerId) {
    for slot in lost_in(gone) {
        let row = slot.row();
        lose(locked, row, gone);
        // Its other threads can't go on without this one, mapped or not.
        let process = row.home().get().row();
        if let Some(memory) = process.memory().get()
            && group_of(process).is_none()
        {
            tear(locked, memory);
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
        if !released && id.part().busy().load() == turns::UNHELD {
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
pub(crate) fn restore(locked: Locked, lender: &Process, memory: MemoryId) {
    let row = memory.row();
    if !row.torn().load() {
        return;
    }
    for id in Maps::all(memory) {
        let bits = id.row().flags().load() & (flags::MAY_WRITE | flags::WRITABLE | flags::LAST);
        change_flags(locked, id, bits);
    }
    turns::reset(locked, lender, memory);
    locked.set(row.torn(), false);
    locked.confirm(row.torn());
}
