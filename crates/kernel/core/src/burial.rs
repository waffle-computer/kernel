//! A Worker that the page gives up, or that is gone. `condemn` tells it to stop. With mappings even exit waits for `bury`. Until it
//! has stopped, it may still store what takes no lock: into its blocks, into the memories and rows of its processes, and the
//! position of a file that only one process has. So all of that is kept from others until `bury`, which the page calls when the
//! Worker has provably stopped. `revive` gives its number to another one.
use crate::calls::begin;
use crate::cuts::drop_charged_of;
use crate::ends::{
    close_orphan, finish_closing, give_up_blocks, go_on_after_cut, hand_over, leave, let_go,
    release_handle,
};
use crate::jobs::{forget_wish, running_in};
use crate::long_writes::free_held;
use crate::mappings::recovery;
use crate::memories::{forget_memories, lose_memory};
use crate::terminals;
use crate::waits::wake_waiters;
use crate::workers::demand_if_queued;
use abi::layout::{FileKind, WorkerState, caller, taken_over};
use abi::times::Moment;
use abi::{Answer, Refusal};
use ground::edit::{Edit, edit};
use ground::held_pages::has_held;
use ground::ids::{FileId, HandleId, Owner, Slot, WorkerId};
use ground::lock::{self, Locked};
use ground::tables::files::{BlockOwner, InFolder};
use ground::tables::global;
use ground::tables::processes::{Programs, Signal, Status};
use ground::tables::store::HandleOwner;

/// Retirement blocks new locked operations. A Worker may still be in the
/// middle of an exchange, so keep all its programs until it stops in that case.
#[unsafe(no_mangle)]
pub extern "C" fn condemn(caller: u32, gone: u32, now: Moment) -> Answer {
    let gone = WorkerId::at(gone);
    for_everybody(caller, |edit| {
        let locked = *edit;
        locked.retire(gone);
        locked.set(gone.row().state(), WorkerState::Dead);
        if !recovery::defer(locked, gone) {
            end_programs(edit, gone, true, now);
        }
        go_on_after_cut(locked, now);
        Ok(())
    })
}
/// The page has condemned this Worker and is waiting for proof that it stopped. Check
/// the caller before decoding it, because an unknown owner would become the page.
#[unsafe(no_mangle)]
pub extern "C" fn release_retired(caller: u32, gone: u32) {
    if caller == Owner::PAGE.index() << caller::SLOT_BITS && gone < WorkerId::MOST {
        lock::release_retired(WorkerId::at(gone));
    }
}
/// If the Worker `gone` had the lock, what it had half done is undone or finished, and others can have the lock. Answers how many
/// words were put back, minus the number of a finished change, or `taken_over::NOT_THEIRS` when it didn't have the lock.
///
/// # Safety
///
/// The caller must ensure that the Worker `gone` has stopped for good.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn take_over(caller: u32, gone: u32) -> i32 {
    let (me, mut outside) = begin(caller);
    // SAFETY: by the contract of this function `gone` has stopped. This is the start of a call, so without the lock.
    let settled = unsafe { lock::take_over(&mut outside, me.worker, Owner::at(gone)) };
    settled.unwrap_or(taken_over::NOT_THEIRS)
}
/// After `take_over`: the Worker `gone` writes nothing any more, so what it had can be somebody else's. Everybody looks again,
/// because it may have changed something and told nobody.
#[unsafe(no_mangle)]
pub extern "C" fn bury(caller: u32, gone: u32, now: Moment) -> Answer {
    let gone = WorkerId::at(gone);
    for_everybody(caller, |edit| {
        let locked = *edit;
        recovery::recover(locked, gone);
        close_orphans(locked, Some(InFolder::told_by(gone.into())));
        terminals::recover_page(locked);
        locked.set(gone.row().state(), WorkerState::Dead);
        end_programs(edit, gone, false, now);
        // What this Worker was ending when it was lost, or the page in a burial before.
        go_on_after_cut(locked, now);
        release_rows(locked, gone, now);
        hand_over(locked, BlockOwner::from(gone), None, 0, 0);
        free_own(locked, gone);
        forget_memories(locked, gone);
        clear(locked, gone);
        locked.add(global::deaths(), 1);
        Ok(())
    })
}
/// Another Worker can have the number now. It knows nothing yet.
#[unsafe(no_mangle)]
pub extern "C" fn revive(caller: u32, gone: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let gone = WorkerId::at(gone);
    lock::with(&mut outside, me.worker, |locked| {
        locked.set(gone.row().state(), WorkerState::Off);
        let known = gone.knowledge();
        for programs in [known.start(), known.forks(), known.all_forks()] {
            forget(locked, programs);
        }
        forget_wish(locked, gone);
        locked.admit(gone);
        Ok::<_, Refusal>(())
    })
    .into()
}
fn forget(me: Locked, programs: &Programs) {
    for word in programs {
        if !word.is(0) {
            me.set(word, 0);
        }
    }
}
/// The page gives this Worker nothing any more, if it has still had nothing to do since `stamp` and no process lives there, such as
/// one without a program that holds connections. Answers whether that is so.
#[unsafe(no_mangle)]
pub extern "C" fn end_resting(caller: u32, resting: u32, stamp: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    let resting = WorkerId::at(resting);
    lock::with(&mut outside, me.worker, |locked| {
        let row = resting.row();
        let rests = row.state().is(WorkerState::Idle)
            && row.load().is(0)
            && row.used().is(stamp)
            && running_in(resting).next().is_none();
        if rests {
            locked.set(row.state(), WorkerState::Dead);
        }
        Ok::<_, Refusal>(rests)
    })
    .into()
}
/// The page gives up the whole system, and nobody uses the tables afterwards. Every Worker is told to stop and woken, so that none
/// sleeps when the page ends it: Chromium would keep a sleeping one for two seconds.
#[unsafe(no_mangle)]
pub extern "C" fn dismiss_all(caller: u32) -> Answer {
    for_everybody(caller, |locked| {
        for worker in WorkerId::first(WorkerId::MOST) {
            locked.retire(worker);
        }
        Ok(())
    })
}
/// The disk Worker is gone, and what it was doing has ended. It may have taken some from the list of who waits for it, and told
/// them nothing.
#[unsafe(no_mangle)]
pub extern "C" fn end_disk_waits(caller: u32) -> Answer {
    for_everybody(caller, |locked| {
        wake_waiters(*locked, global::disk_wait());
        Ok(())
    })
}
/// A change after which everybody looks again.
#[inline(always)]
fn for_everybody(caller: u32, change: impl FnOnce(Edit) -> Result<(), Refusal>) -> Answer {
    let (me, mut outside) = begin(caller);
    let changed = edit(&mut outside, me.worker, change);
    if changed.is_ok() {
        lock::wake_everybody(&mut outside, me.worker);
        demand_if_queued();
    }
    changed.into()
}

// What it had

/// The rows that nobody can have yet, because this Worker may still write into them.
fn held_by(gone: WorkerId) -> impl Iterator<Item = Slot> {
    Slot::first(Slot::count()).filter(move |slot| slot.row().held_by().is(Some(gone)))
}

// What happens to the programs of the Worker, and to what it had

/// The programs end for everybody: their status, pipes and wakes. `stops` says that the Worker may still write.
fn end_programs(edit: Edit, gone: WorkerId, stops: bool, now: Moment) {
    let me = *edit;
    for slot in running_in(gone) {
        let row = slot.row();
        if stops {
            me.set(row.held_by(), Some(gone));
            lose_memory(me, row, gone);
        }
        let keeper = if stops {
            Some(BlockOwner::from(gone))
        } else {
            None
        };
        give_up_blocks(me, slot, keeper);
        me.savepoint();
        drop_charged_of(edit, row);
        leave(me, slot, Status::ended_by(Signal::KILL), now);
        me.savepoint();
    }
}
fn release_rows(me: Locked, gone: WorkerId, now: Moment) {
    for slot in held_by(gone) {
        let_go(me, slot, now);
    }
}
/// Open files that nobody has, and that somebody was still closing.
///
/// Some in a folder of the computer are closed already, and only the host has to hear so. Of those in `theirs`, which a Worker had closed
/// that is gone, it hears from this one, and it may have heard before. Of the others it hears from whoever has closed them. That one
/// lives, or `bury` comes for it, and it needs no lock to make such a row free. So this looks only once at what kind of file it is.
fn close_orphans(me: Locked, theirs: Option<InFolder>) {
    for file in FileId::first(FileId::MOST).filter(|file| file.row().refs().is(0)) {
        let row = file.row();
        match row.kind().get() {
            Some(FileKind::Free) => continue,
            Some(FileKind::Folder) if theirs.is_some_and(|theirs| row.in_folder().is(theirs)) => {
                lock::tell_later(me, file);
            }
            Some(FileKind::Folder) if row.in_folder().get().is_untold() => continue,
            _ => close_orphan(me, file),
        }
        me.savepoint();
    }
}
/// The lock was with a change that was cut off, and that is undone up to its last savepoint. Before that a file may have lost its last
/// holder, or a process its descriptor, and not all that goes with it is gone. Closing it wakes others. So a Worker that has stopped
/// first loses its trust in what its programs have mapped, as in `bury`, which may come much later.
#[unsafe(no_mangle)]
fn finish_interrupted(me: Locked, gone: Owner) {
    if gone != me.worker() && gone.index() < WorkerId::MOST {
        recovery::recover(me, gone.as_worker());
    }
    close_orphans(me, None);
    for slot in Slot::first(Slot::count()) {
        let row = slot.row();
        if !row.closing().is(None) {
            finish_closing(me, row);
            me.savepoint();
        }
    }
}
/// What the Worker had for itself, and no process: the file of a program that it was about to start, and pages for a long write.
fn free_own(me: Locked, gone: WorkerId) {
    let owner = HandleOwner::Worker(gone.into());
    for handle in HandleId::open() {
        if handle.row().owner().is(owner) {
            release_handle(me, handle);
            me.savepoint();
        }
    }
    if has_held(gone.into()) {
        free_held(me, gone.into());
        me.savepoint();
    }
}
/// What the Worker told about itself.
fn clear(me: Locked, gone: WorkerId) {
    let row = gone.row();
    for word in [
        row.memories(),
        row.load(),
        row.active(),
        row.spare(),
        row.pages(),
        row.dropped(),
    ] {
        me.set(word, 0);
    }
}
