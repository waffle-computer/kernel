//! The first mapping of a memory that several processes share. A member that
//! is lost may still store there, and into a copy that is made meanwhile. So
//! the first mapping waits until nobody can. Everything else in that memory
//! goes on, and one that has mappings already is torn instead.
use super::turns;
use crate::calls::{Caller, begin};
use crate::held::Step;
use crate::memory_groups::{group_of, has_writer};
use crate::waits::wait_alone;
use abi::layout::Errno;
use abi::mappings::MappingWait;
use abi::{Reply, Stop};
use ground::ids::{MemoryId, Slot};
use ground::lock::{self, Locked, Quiet};
use ground::tables::memory_groups::Loss;
use ground::tables::processes::Process;

/// Everybody who has this memory, also a member that is over while somebody
/// may still write for it. Its row can be behind those that are in use.
fn members(memory: MemoryId) -> impl Iterator<Item = Slot> {
    Slot::first(Slot::count()).filter(move |slot| slot.row().memory().is(Some(memory)))
}

fn is_closed(_: Quiet, process: &Process, memory: MemoryId) -> bool {
    if group_of(process).is_none() || !memory.row().maps().is(None) {
        return false;
    }
    let is_lost = memory.row().lost().iter().any(|word| !word.is(0));
    // An ordinary end marks nothing in the memory, but its runner goes on.
    let is_written = |slot: Slot| {
        let row = slot.row();
        !row.lost_at().is(Loss::NONE) && has_writer(row, None)
    };
    is_lost || members(memory).any(is_written)
}

/// Before anything is changed or reserved. The bridge waits only with a
/// request that has nothing in hand. Any other one goes back to the guest.
pub(super) fn pass(quiet: Quiet, process: &Process, memory: MemoryId) -> Result<(), Errno> {
    if is_closed(quiet, process, memory) {
        return Err(Errno::EAGAIN);
    }
    Ok(())
}

/// Whoever opens the gate marks them first, under the same lock. No undo
/// takes a mark back, so the wake also comes when that call is cut short.
pub(crate) fn wake_members(locked: Locked, memory: MemoryId) {
    for slot in members(memory) {
        locked.wake(slot);
    }
}

const _: MappingWait = mapping_wait;

/// A first mapping was told `EAGAIN`. Without a wait before it, an open gate
/// says so once more: the answer was about something else, or it is out of
/// date, and only the guest may begin anew.
#[unsafe(no_mangle)]
pub extern "C" fn mapping_wait(caller: u32, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        look(locked.quiet(), me, Step(how))
    })
    .into()
}

#[inline(always)]
fn look(quiet: Quiet, me: Caller, step: Step) -> Result<u32, Stop> {
    let memory = me.process.memory().get().ok_or(Errno::ENOTSUP)?;
    turns::intact(quiet, memory)?;
    if is_closed(quiet, me.process, memory) {
        return Err(Stop::NotYet(wait_alone(me.slot)));
    }
    if !step.is_again() {
        return Err(Errno::EAGAIN.into());
    }
    Ok(0)
}
