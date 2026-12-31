//! `posix_spawn`: a child that begins with signals, a session and a group of its own. All of it is one change, so without the
//! right to such a group there is no child. JavaScript does the file actions, and starts the program.
use crate::calls::begin;
use crate::groups::{begin_session, group_from, join};
use crate::memory_groups::join_group;
use crate::processes::{be_born, make_child};
use crate::signals::{STOPS, UNCATCHABLE, drop, settle};
use abi::layout::spawn_how;
use abi::{Answer, Refusal};
use ground::ids::Slot;
use ground::lock::{self, Locked};
use ground::tables::processes::{Process, Signal, SignalSet};

/// The child's row, or a negative errno. `how` has the bits of `spawn_how`, which say whether `group` and `mask` count, and the
/// child neither handles nor ignores the signals `defaults`. `now` is when it begins.
#[unsafe(no_mangle)]
pub extern "C" fn spawn_child(
    caller: u32,
    now: f64,
    how: u32,
    group: i32,
    mask: u32,
    defaults: u32,
) -> Answer {
    let (me, mut outside) = begin(caller);
    let asks = |bit: u32| how & bit != 0;
    lock::with(&mut outside, me.worker, |locked| {
        let slot = make_child(locked, me)?;
        let child = slot.row();
        locked.set(child.critical(), 0);
        forget_handlers(locked, child, SignalSet::from_bits(defaults));
        if asks(spawn_how::HAS_MASK) {
            let held = SignalSet::from_bits(mask).without(UNCATCHABLE);
            locked.set(child.blocked(), held);
        }
        // In the order of Linux's C libraries: whoever leads a session can't go into another group.
        if asks(spawn_how::BEGINS_SESSION) {
            begin_session(locked, child)?;
        }
        if asks(spawn_how::HAS_GROUP) {
            let session = child.session().get();
            join(locked, child, session, group_from(group)?)?;
        }
        if asks(spawn_how::SHARES_MEMORY) {
            join_group(locked, me, slot)?;
        }
        // SIGCONT comes only to the group that it has left. So it is not stopped with that one, as if the stop had come a moment later.
        if child.group().get() != me.process.group().get() {
            drop(locked, child.shared(), STOPS);
        }
        be_born(Some(me.thread.home().get()), slot, now);
        settle(locked, child);
        Ok::<Slot, Refusal>(slot)
    })
    .into()
}
/// Nothing waits for the child yet, so there is nothing to look at again.
#[inline(always)]
fn forget_handlers(me: Locked, child: &Process, signals: SignalSet) {
    me.set(child.caught(), child.caught().get().without(signals));
    me.set(child.ignored(), child.ignored().get().without(signals));
    if signals.has(Signal::CHLD) {
        me.set(child.no_child_wait(), false);
        me.set(child.no_child_stop(), false);
    }
}
