//! Waiting for a word of the program's own memory, which its locks are made of: `memory.atomic.wait32`, `wait64` and `notify`.
//!
//! This module never sees that word. The part beside the program looks at it once its thread counts as a waiter, and whoever wakes
//! has changed the word before it asks here whether somebody waits. So one of the two always sees the other, and a wake that nobody
//! waits for takes no lock.
//!
//! Whoever may write to that word may wake: the threads of the process, and in a memory group all of its members.
use crate::calls::begin;
use crate::held::Step;
use crate::memory_groups::group_of;
use crate::signals::{rows_in_use, threads_of};
use crate::waits::wait_alone;
use abi::layout::{Futex, WaitResult};
use abi::{Answer, Refusal, Reply, Small, Stop};
use ground::ids::Slot;
use ground::lock::{self, Locked, Quiet};
use ground::tables::processes::Process;
use ground::word::Word;

/// Who waits for words of one memory.
struct Counts {
    waiters: &'static Word<u32>,
    /// How many ever began to, so that the one that waits longest is woken first.
    turns: &'static Word<u32>,
}
impl Counts {
    /// Of the memory that this process has. When it shares that with others, they are in the memory's own row.
    #[inline(always)]
    fn of(process: &'static Process) -> Counts {
        let (waiters, turns) = match group_of(process).map(|memory| memory.group().row()) {
            Some(shared) => (shared.waiters(), shared.turns()),
            None => (process.waiters(), process.turns()),
        };
        Counts { waiters, turns }
    }
}

/// The caller waits for `address` from now on. It has to look at the word after this, and [leave](leave_wait) when that has
/// changed.
#[unsafe(no_mangle)]
pub extern "C" fn enter_wait(caller: u32, address: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with_hot(&mut outside, me.worker, |locked| {
        let row = me.thread;
        let Counts { waiters, turns } = Counts::of(me.process);
        locked.add_hot(turns, 1);
        locked.set_hot(row.futex_turn(), turns.get());
        locked.set_hot(row.futex_at(), address);
        locked.set_hot(row.futex(), Futex::Waiting);
        locked.add_hot(waiters, 1);
        locked.confirm(waiters);
        Ok(())
    })
    .into()
}
/// What became of the wait. `Changed` says that the caller isn't waiting any more although nobody has woken it, because a signal
/// handler ran meanwhile. Then it begins anew.
#[unsafe(no_mangle)]
pub extern "C" fn waited(caller: u32, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    // Before the look at the row, so that a wake after that look is seen.
    let seen = wait_alone(me.slot);
    let goes_on = !Step(how).is_late();
    let row = me.thread;
    if goes_on && row.futex().load() == Some(Futex::Waiting) {
        return Err(Stop::NotYet(seen)).into();
    }
    lock::with_hot(&mut outside, me.worker, |locked| {
        // Whoever had woken it may have been cut off, and then that was taken back.
        if goes_on && row.futex().is(Futex::Waiting) {
            return Err(Stop::NotYet(seen));
        }
        let otherwise = if goes_on {
            WaitResult::Changed
        } else {
            WaitResult::Late
        };
        Ok(leave(locked, row, otherwise).small())
    })
    .into()
}
/// The caller doesn't wait any more. It may have been woken before that, and otherwise the word has changed.
#[unsafe(no_mangle)]
pub extern "C" fn leave_wait(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    // Only the thread itself begins to wait.
    if me.thread.futex().is(Futex::None) {
        return Ok(WaitResult::Changed).into();
    }
    lock::with_hot(&mut outside, me.worker, |locked| {
        Ok(leave(locked, me.thread, WaitResult::Changed))
    })
    .into()
}
/// A handler ran while the caller waited, so [`leave_wait`] came first. The wake that it had then is still for that wait.
#[unsafe(no_mangle)]
pub extern "C" fn wake_again(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        locked.set(me.thread.futex(), Futex::Woken);
        Ok::<_, Refusal>(())
    })
    .into()
}
/// Takes a thread out of its wait, whatever that was for.
pub fn stop_waiting(me: Locked, row: &Process) {
    if row.futex().is(Futex::None) {
        return;
    }
    if row.futex().is(Futex::Waiting) {
        let Counts { waiters, .. } = Counts::of(row.home().get().row());
        me.add_hot(waiters, -1);
        me.confirm(waiters);
    }
    me.set_hot(row.futex(), Futex::None);
}
fn leave(me: Locked, row: &Process, otherwise: WaitResult) -> WaitResult {
    let is_woken = row.futex().is(Futex::Woken);
    stop_waiting(me, row);
    if is_woken {
        WaitResult::Woken
    } else {
        otherwise
    }
}

/// How many threads were woken. There are never more than rows.
struct Woken(u32);
impl Small for Woken {
    #[inline(always)]
    fn small(self) -> u32 {
        self.0
    }
}
/// Wakes up to `count` threads that wait for `address`, the one that waits longest first. Answers how many.
#[unsafe(no_mangle)]
pub extern "C" fn wake_at(caller: u32, address: u32, count: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let Counts { waiters, .. } = Counts::of(me.process);
    // An atomic load, or a processor could make it before others see what the program has written.
    if waiters.load() == 0 {
        return Ok(Woken(0)).into();
    }
    lock::with_hot(&mut outside, me.worker, |locked| {
        let home = me.thread.home().get();
        if count >= waiters.get() {
            return Ok(Woken(wake_each(locked, home, address, waiters)));
        }
        for woken in 0..count {
            let Some(slot) = next_waiter(locked.quiet(), home, address) else {
                return Ok(Woken(woken));
            };
            wake_waiter(locked, slot, waiters);
        }
        Ok(Woken(count))
    })
    .into()
}
#[inline(always)]
fn wake_waiter(me: Locked, slot: Slot, waiters: &Word<u32>) {
    me.set_hot(slot.row().futex(), Futex::Woken);
    me.add_hot(waiters, -1);
    me.confirm(waiters);
    me.wake(slot);
}
/// Wakes all that wait for `address`. Nobody is left out, so nobody has to be the first, and one walk over the threads is enough. A
/// search for each would be as many walks as there are waiters, with the lock.
fn wake_each(me: Locked, home: Slot, address: u32, waiters: &Word<u32>) -> u32 {
    let memory = group_of(home.row());
    if memory.is_none() {
        return wake_those(me, threads_of(me.quiet(), home), address, waiters);
    }
    // No member has a second thread.
    let members = rows_in_use(me.quiet()).filter(|slot| slot.row().memory().get() == memory);
    wake_those(me, members, address, waiters)
}
#[inline(always)]
fn wake_those(
    me: Locked,
    all: impl Iterator<Item = Slot>,
    address: u32,
    waiters: &Word<u32>,
) -> u32 {
    let mut woken = 0;
    for slot in all.filter(|slot| is_waiting(slot.row(), address)) {
        wake_waiter(me, slot, waiters);
        woken += 1;
    }
    woken
}
#[inline(always)]
fn is_waiting(row: &Process, address: u32) -> bool {
    row.futex().is(Futex::Waiting) && row.futex_at().is(address)
}
fn next_waiter(quiet: Quiet, home: Slot, address: u32) -> Option<Slot> {
    let memory = group_of(home.row());
    if memory.is_none() {
        return first_of(threads_of(quiet, home), address);
    }
    // No member has a second thread.
    let members = rows_in_use(quiet).filter(|slot| slot.row().memory().get() == memory);
    first_of(members, address)
}
/// The one of these that waits longest for `address`.
fn first_of(all: impl Iterator<Item = Slot>, address: u32) -> Option<Slot> {
    let waiting = all.filter(|slot| is_waiting(slot.row(), address));
    let turn = |slot: Slot| slot.row().futex_turn().get();
    // The turns go around, so the difference says which was first.
    let is_before = |one, other| (turn(one).wrapping_sub(turn(other)) as i32) < 0;
    waiting.reduce(|first, next| if is_before(next, first) { next } else { first })
}
