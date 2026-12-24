//! A Worker that the page gives up, or that is gone. `condemn` tells it to stop and ends its programs for everybody. But until it
//! has stopped, it may still store what takes no lock: into its blocks, into the memories and rows of its processes, and the
//! position of a file that only one process has. So all of that is kept from others until `bury`, which the page calls when the
//! Worker has provably stopped. `revive` gives its number to another one.
use crate::calls::{Behind, begin};
use crate::ends::{
    can_anybody_end, can_drop, can_thread_leave, drop_file, finish_or_go_on, free_blocks, hand_over,
    leave, put_descriptor,
};
use crate::memories::put_bit;
use crate::waits::wake_waiters;
use abi::layout::{FileKind, MemoryState, ProcessState, WorkerState, kernel};
use abi::times::Moment;
use abi::{Answer, Refusal};
use ground::Cut;
use ground::ids::{FileId, MemoryId, Slot, WorkerId};
use ground::lock::{self, Locked, Outside, Quiet};
use ground::tables::files::{BlockOwner, File};
use ground::tables::global;
use ground::tables::processes::{Process, Signal, Status};
use ground::word::{OrZero, Word};

/// Nobody has to wait for the browser to stop the Worker `gone`. It is not in the middle of a change now, because this has the
/// lock, and it looks whether it was told to stop each time that it gets the lock. `NotHere` when an end is for TypeScript.
#[unsafe(no_mangle)]
pub extern "C" fn condemn(caller: u32, gone: u32, now: Moment) -> Answer {
    let gone = WorkerId::at(gone);
    for_everybody(caller, |locked| {
        if !can_end_programs(locked.quiet(), gone) {
            return Err(Refusal::NotHere);
        }
        locked.retire(gone);
        locked.set(gone.row().state(), WorkerState::Dead);
        end_programs(locked, gone, true, now);
        Ok(())
    })
}
/// If the Worker `gone` had the lock, what it had half done is undone or finished, and others can have the lock. Answers how many
/// words were put back, minus the number of a finished change, or `kernel::NOT_THEIRS` when it didn't have the lock.
///
/// # Safety
///
/// The caller must ensure that the Worker `gone` has stopped for good.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn take_over(caller: u32, gone: u32) -> i32 {
    let (me, mut outside) = begin(caller);
    // SAFETY: by the contract of this function `gone` has stopped. This is the start of a call, so without the lock.
    let settled = unsafe { lock::take_over(&mut outside, me.worker, WorkerId::at(gone)) };
    settled.unwrap_or(kernel::NOT_THEIRS)
}
/// After `take_over`: the Worker `gone` writes nothing any more, so what it had can be somebody else's. Everybody looks again,
/// because it may have changed something and told nobody. `NotHere` when an end is for TypeScript.
#[unsafe(no_mangle)]
pub extern "C" fn bury(caller: u32, gone: u32, now: Moment) -> Answer {
    let gone = WorkerId::at(gone);
    for_everybody(caller, |locked| {
        if !can_end_programs(locked.quiet(), gone) || !can_release(locked.quiet(), gone) {
            return Err(Refusal::NotHere);
        }
        close_orphans(locked);
        locked.set(gone.row().state(), WorkerState::Dead);
        end_programs(locked, gone, false, now);
        release_rows(locked, gone, now);
        free_blocks(locked, BlockOwner::from(gone));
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
        for word in gone.knowledge().words() {
            if !word.is(0) {
                locked.set(word, 0);
            }
        }
        locked.admit(gone);
        Ok::<_, Refusal>(())
    })
    .into()
}
/// For a page that gives up the whole system. Every Worker is told to stop and woken, so that none sleeps when it is ended:
/// Chromium would keep a sleeping one for two seconds. Nobody uses the tables afterwards.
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
        wake_waiters(locked, global::disk_wait());
        Ok(())
    })
}
/// A change after which everybody looks again.
#[inline(always)]
fn for_everybody(caller: u32, change: impl FnOnce(Locked) -> Result<(), Refusal>) -> Answer {
    let (me, mut outside) = begin(caller);
    let changed = lock::with(&mut outside, me.worker, change);
    if changed.is_ok() {
        wake_everybody(&mut outside, me.worker);
    }
    changed.into()
}
#[inline(always)]
fn wake_everybody(outside: &mut Outside, own: WorkerId) {
    lock::wake_everybody(outside, own);
}

// What is asked before the first change

fn programs_of(gone: WorkerId) -> impl Iterator<Item = Slot> {
    Slot::first(global::proc_high().get()).filter(move |slot| slot.row().runs_in(gone))
}
fn can_end_programs(quiet: Quiet, gone: WorkerId) -> bool {
    programs_of(gone).all(|slot| can_thread_leave(quiet, slot))
}
/// What `release_rows` and `close_orphans` close.
fn can_release(quiet: Quiet, gone: WorkerId) -> bool {
    let has_orphans = orphans().next().is_some();
    let mut orphans_and_kept = orphans().chain(kept_by(gone));
    !has_orphans && kept_by(gone).next().is_none()
        || can_anybody_end() && orphans_and_kept.all(|file| can_drop(quiet, Some(file)))
}
