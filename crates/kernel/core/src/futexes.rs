//! Private words belong to a process or memory group. Mapped words belong
//! to a file, so programs with different addresses can wake one another.
//! The bridge checks the word after registration. A concurrent change
//! must either be seen by that check or find the waiter here.
use crate::calls::begin;
use crate::held::Step;
use crate::mappings::futex;
use crate::memory_groups::group_of;
use crate::signals::{rows_in_use, threads_of};
use crate::waits::wait_alone;
use abi::layout::{Futex, WaitResult};
use abi::{Answer, Refusal, Reply, Small, Stop};
use ground::free::Table;
use ground::ids::{MemoryObjectId, Slot};
use ground::lock::{self, Locked, Quiet};
use ground::tables::processes::Process;
use ground::word::Word;

/// Who waits for words of one memory or one file.
struct Counts {
    waiters: &'static Word<u32>,
    /// How many ever began to, so that the one that waits longest is woken first.
    turns: &'static Word<u32>,
}
impl Counts {
    #[inline(always)]
    fn of(process: &'static Process, file: Option<MemoryObjectId>) -> Counts {
        if let Some(id) = file {
            return Counts {
                waiters: id.row().waiters(),
                turns: id.row().turns(),
            };
        }
        let (waiters, turns) = match group_of(process).map(|memory| memory.group().row()) {
            Some(shared) => (shared.waiters(), shared.turns()),
            None => (process.waiters(), process.turns()),
        };
        Counts { waiters, turns }
    }

    #[inline(always)]
    fn remove(&self, locked: Locked, row: &Process) {
        locked.add_hot(self.waiters, -1);
        locked.confirm(self.waiters);
        if let Some(file) = row.futex_in().get() {
            locked.set_hot(row.futex_in(), None);
            if self.waiters.is(0) {
                futex::released(locked, file);
            }
        }
    }
}

/// Register before comparing. Zero selects the private word. A positive
/// answer names the home part, with its byte offset in the first stage slot.
#[unsafe(no_mangle)]
pub extern "C" fn enter_wait(caller: u32, address: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with_hot(&mut outside, me.worker, |locked| {
        let row = me.thread;
        let mapped = futex::resolve(locked.quiet(), me.process, address)?;
        let file = mapped.map(|key| key.file);
        let Counts { waiters, turns } = Counts::of(me.process, file);
        locked.add_hot(turns, 1);
        locked.set_hot(row.futex_turn(), turns.get());
        if let Some(key) = mapped {
            locked.set_hot(row.futex_in(), file);
            locked.set_hot(row.futex_at(), key.word);
        } else {
            locked.set_hot(row.futex_at(), address);
        }
        locked.set_hot(row.futex(), Futex::Waiting);
        locked.add_hot(waiters, 1);
        locked.confirm(waiters);
        Ok(mapped.map(|key| key.stage(me)))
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
        Counts::of(row.home().get().row(), row.futex_in().get()).remove(me, row);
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
    // Only a resident memory can have mappings. Its list may be changing
    // under the lock even when this process has no private waiters.
    if me.process.memory().is(None) && me.process.waiters().load() == 0 {
        return Ok(Woken(0)).into();
    }
    lock::with_hot(&mut outside, me.worker, |locked| {
        let home = me.thread.home().get();
        let mapped = futex::resolve(locked.quiet(), me.process, address)?;
        let file = mapped.map(|key| key.file);
        let at = mapped.map_or(address, |key| key.word);
        let counts = Counts::of(me.process, file);
        let waiters = counts.waiters.get();
        if waiters == 0 {
            return Ok(Woken(0));
        }
        if count >= waiters {
            return Ok(Woken(wake_each(locked, home, file, at, &counts)));
        }
        for woken in 0..count {
            let Some(slot) = next_waiter(locked.quiet(), home, file, at) else {
                return Ok(Woken(woken));
            };
            wake_waiter(locked, slot, &counts);
        }
        Ok(Woken(count))
    })
    .into()
}
#[inline(always)]
fn wake_waiter(me: Locked, slot: Slot, counts: &Counts) {
    me.set_hot(slot.row().futex(), Futex::Woken);
    counts.remove(me, slot.row());
    me.wake(slot);
}
/// Wakes all that wait for `address`. Nobody is left out, so nobody has to be the first, and one walk over the threads is enough. A
/// search for each would be as many walks as there are waiters, with the lock.
fn wake_each(
    me: Locked,
    home: Slot,
    file: Option<MemoryObjectId>,
    address: u32,
    counts: &Counts,
) -> u32 {
    if file.is_some() {
        return wake_those(me, rows_in_use(me.quiet()), file, address, counts);
    }
    let memory = group_of(home.row());
    if memory.is_none() {
        return wake_those(me, threads_of(me.quiet(), home), None, address, counts);
    }
    // No member has a second thread.
    let members = rows_in_use(me.quiet()).filter(|slot| slot.row().memory().get() == memory);
    wake_those(me, members, None, address, counts)
}
#[inline(always)]
fn wake_those(
    me: Locked,
    all: impl Iterator<Item = Slot>,
    file: Option<MemoryObjectId>,
    address: u32,
    counts: &Counts,
) -> u32 {
    let mut woken = 0;
    for slot in all.filter(|slot| is_waiting(slot.row(), file, address)) {
        wake_waiter(me, slot, counts);
        woken += 1;
    }
    woken
}
/// `address` is one of its own memory, or the place of a word in `file`. Both can be the same number.
#[inline(always)]
fn is_waiting(row: &Process, file: Option<MemoryObjectId>, address: u32) -> bool {
    row.futex().is(Futex::Waiting) && row.futex_at().is(address) && row.futex_in().is(file)
}
fn next_waiter(
    quiet: Quiet,
    home: Slot,
    file: Option<MemoryObjectId>,
    address: u32,
) -> Option<Slot> {
    if file.is_some() {
        return first_of(rows_in_use(quiet), file, address);
    }
    let memory = group_of(home.row());
    if memory.is_none() {
        return first_of(threads_of(quiet, home), None, address);
    }
    // No member has a second thread.
    let members = rows_in_use(quiet).filter(|slot| slot.row().memory().get() == memory);
    first_of(members, None, address)
}
/// The one of these that waits longest for `address`.
fn first_of(
    all: impl Iterator<Item = Slot>,
    file: Option<MemoryObjectId>,
    address: u32,
) -> Option<Slot> {
    let waiting = all.filter(|slot| is_waiting(slot.row(), file, address));
    let turn = |slot: Slot| slot.row().futex_turn().get();
    // The turns go around, so the difference says which was first.
    let is_before = |one, other| (turn(one).wrapping_sub(turn(other)) as i32) < 0;
    waiting.reduce(|first, next| if is_before(next, first) { next } else { first })
}
