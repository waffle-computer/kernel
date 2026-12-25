//! The alarm of a process, which `alarm` and `setitimer` set. All its threads share it, and it goes on with the next program.
//!
//! One thread sees to it: the one that has set it, and when that one leaves, another. It wakes when the alarm is due and rings it,
//! so no Worker needs a timer that outlives its program.
use crate::calls::{Caller, begin};
use crate::ends::can_signal;
use crate::signals::{send, threads_of};
use abi::layout::ProcessState;
use abi::times::{Milliseconds, Moment};
use abi::{Answer, Refusal};
use ground::Cut;
use ground::host;
use ground::ids::Slot;
use ground::lock::{self, Locked};
use ground::tables::area::Loaded;
use ground::tables::processes::{Process, Signal};

const NONE: Milliseconds = Milliseconds(0.0);
/// One that is due and hasn't rung yet is still set, and 0 would say that it isn't. The least that a `timeval` can say.
const LEAST: f64 = 1e-3;

/// Tells how long it takes until the alarm rings, or 0 when none is set, and then how long after that it rings again, or 0. With
/// `changes` the caller sets it to the two times, or stops it when `left` is 0.
#[unsafe(no_mangle)]
pub extern "C" fn alarm_into(
    caller: u32,
    changes: i32,
    left: Milliseconds,
    every: Milliseconds,
) -> Loaded {
    let (me, mut outside) = begin(caller);
    let now = host::moment(&outside);
    let out = me.area().times();
    lock::with(&mut outside, me.worker, |locked| {
        let (was_left, was_every) = setting(me.process, now);
        out.at(0).put(was_left);
        out.at(1).put(was_every);
        if changes != 0 {
            set(locked, me, now, left, every);
        }
        Ok::<_, Refusal>(out)
    })
    .into()
}
#[inline(always)]
fn set(locked: Locked, me: Caller, now: Moment, left: Milliseconds, every: Milliseconds) {
    let process = me.process;
    // Whoever saw to the one before finds out when that would have been due.
    if left == NONE {
        return locked.set(process.alarm_by(), None);
    }
    locked.set(process.alarm_by(), Some(me.slot));
    locked.set(process.alarm_at(), now.after(left));
    locked.set(process.alarm_every(), every);
}
#[inline(always)]
fn setting(process: &Process, now: Moment) -> (Milliseconds, Milliseconds) {
    if process.alarm_by().is(None) {
        return (NONE, NONE);
    }
    let Milliseconds(left) = process.alarm_at().get().since(now);
    (Milliseconds(left.max(LEAST)), process.alarm_every().get())
}
/// For the thread that sees to it, once it is due.
#[unsafe(no_mangle)]
pub extern "C" fn ring_alarm(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let now = host::moment(&outside);
    lock::with(&mut outside, me.worker, |locked| {
        let due = me.process.alarm_at().get();
        // Another thread may have set it anew meanwhile.
        if !me.process.alarm_by().is(Some(me.slot)) || due > now {
            return Ok(());
        }
        let home = me.thread.home().get();
        if !can_signal(locked.quiet(), core::iter::once(home)) {
            return Err(Refusal::NotHere);
        }
        let every = me.process.alarm_every().get();
        if every == NONE {
            locked.set(me.process.alarm_by(), None);
        } else {
            locked.set(me.process.alarm_at(), next_due(due, every, now));
        }
        send(locked, home, Signal::ALRM);
        Ok(())
    })
    .into()
}
/// Counted from when it was last due, so that it keeps its beat however late it rings. What it has missed meanwhile doesn't follow.
#[inline(always)]
fn next_due(due: Moment, Milliseconds(every): Milliseconds, now: Moment) -> Moment {
    let missed = (now.since(due).0 / every) as i64;
    due.after(Milliseconds((missed + 1) as f64 * every))
}
/// The thread that leaves may be the one that sees to the alarm. Then another one does from now on, and wakes to learn when: one
/// that runs, if there is any, because the others still wait for a Worker. After the last one it is the next program, which has the
/// row of the process.
pub fn pass_alarm_on(me: Locked, slot: Slot) {
    let home = slot.row().home().get();
    let process = home.row();
    if !process.alarm_by().is(Some(slot)) {
        return;
    }
    let goes_on = |&other: &Slot| other != slot && (other != home || !process.first_left().get());
    let others = || threads_of(me.quiet(), home).filter(goes_on);
    let running = others().find(|other| other.row().state().is(ProcessState::Running));
    let next = running.or_else(|| others().last()).unwrap_or(home);
    me.set(process.alarm_by(), Some(next));
    me.wake(next);
}
