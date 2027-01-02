//! The threads of a program, which know each other by numbers of their own.
use crate::calls::{Caller, begin};
use crate::jobs::{Request, place, set_job};
use crate::limits;
use crate::memories::memory_of;
use crate::memory_groups::group_of;
use crate::processes::{begin_row, begin_thread, free_slot, is_at_limit};
use crate::signals::{pass_on, send_to_thread, stands_still, threads_of, wake_threads};
use abi::layout::{ChildNews, Errno, Job, kernel};
use abi::stored::Stored;
use abi::times::Moment;
use abi::{Answer, Refusal, Small};
use ground::ids::{BlockId, ProgramId, Slot};
use ground::lock::{self, Locked, Quiet};
use ground::tables::processes::{Lives, Process, Reason, Signal, SignalSet};
use ground::word::{Named, OrMinusOne};

/// The number of a thread that is about to end. In a call it stands for the caller.
pub const NO_THREAD: i32 = 0;

#[inline(always)]
fn find(quiet: Quiet, me: Caller, thread: i32) -> Result<Slot, Errno> {
    if thread == NO_THREAD {
        return Ok(me.slot);
    }
    threads_of(quiet, me.thread.home().get())
        .find(|slot| slot.row().thread().is(thread))
        .ok_or(Errno::ESRCH)
}
/// The number by which other programs would know a thread.
#[unsafe(no_mangle)]
pub extern "C" fn thread_id(caller: u32, thread: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        Ok(find(locked.quiet(), me, thread)?.row().pid().get())
    })
    .into()
}
/// `pthread_kill` and `raise`. Signal 0 only looks for the thread.
#[unsafe(no_mangle)]
pub extern "C" fn thread_kill(caller: u32, thread: i32, signal: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let slot = find(locked.quiet(), me, thread)?;
        if let Some(signal) = Signal::from_word(signal) {
            send_to_thread(locked, slot, signal);
        }
        Ok(())
    })
    .into()
}
/// From now on the thread runs only the end of libc's own code. Nobody finds it by its number any more, and it gets no signals.
#[unsafe(no_mangle)]
pub extern "C" fn retire(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let row = me.thread;
        if row.home().is(me.slot) || has_to_end(me.process, row) {
            return Err(Refusal::from(Errno::ESRCH));
        }
        let taken = SignalSet::ALL.without(row.blocked().get());
        pass_on(locked, row.home().get(), taken);
        locked.set(row.thread(), NO_THREAD);
        locked.set(row.blocked(), SignalSet::ALL);
        locked.set(row.pending(), SignalSet::NONE);
        Ok(())
    })
    .into()
}
/// A program that is stopped takes what else would end it only once it goes on.
pub fn has_to_end(process: &Process, thread: &Process) -> bool {
    match thread.kill().get() {
        None => false,
        Some(Reason::Leaving | Reason::Signal(Signal::KILL)) => true,
        Some(Reason::Signal(_)) => process.stopped().is(None),
    }
}

// Beginning and standing still

/// The number that a program has for a thread. The first has 1.
#[derive(Clone, Copy)]
struct Number(i32);
impl Small for Number {
    #[inline(always)]
    fn small(self) -> u32 {
        self.0 as u32
    }
}
/// Another thread for the process of the caller. A Worker that has nothing to do gets it, or it waits in the queue. `version` says
/// which contents of its file the process runs, when that is where its program is. Those are the two words of that time.
#[unsafe(no_mangle)]
pub extern "C" fn spawn_thread(
    caller: u32,
    program: u32,
    argument: i32,
    version_low: u32,
    version_high: i32,
    now: Moment,
) -> Answer {
    let (me, mut outside) = begin(caller);
    let version = (version_high as i64) << u32::BITS | version_low as i64;
    lock::with(&mut outside, me.worker, |locked| {
        let (slot, number) = make_thread(locked, me, version)?;
        begin_thread(me.slot, slot, now.0);
        let memory = memory_of(me.thread).get();
        let job = Request {
            kind: Job::Thread,
            program: Some(ProgramId::at(program)),
            block: BlockId::at(0),
            bytes: 0,
            value: argument,
            arena: number,
            from: <OrMinusOne<_> as Stored>::bits(memory),
        };
        set_job(locked, slot, job, slot.row());
        place(locked, slot, now);
        Ok::<_, Refusal>(Number(number))
    })
    .into()
}
/// Whether the process has as many threads as it may have.
#[inline(always)]
fn has_all_threads(quiet: Quiet, home: Slot) -> bool {
    const MOST: u32 = kernel::MAX_THREADS as u32;
    // The count is right or too high, so the list is seldom looked at.
    home.row().threads().get() >= MOST && threads_beside(quiet, home) >= MOST
}
/// The threads beside the first. One that has said its last call doesn't count, though it keeps its row until its Worker has left it.
#[inline(never)]
pub fn threads_beside(quiet: Quiet, home: Slot) -> u32 {
    threads_of(quiet, home)
        .filter(|&slot| slot != home && !slot.row().thread().is(NO_THREAD))
        .count() as u32
}
#[inline(always)]
fn make_thread(me: Locked, caller: Caller, version: i64) -> Result<(Slot, i32), Errno> {
    let (own, process) = (caller.thread, caller.process);
    // What a group knows of its members is about processes with one thread each.
    if group_of(process).is_some() {
        return Err(Errno::ENOSYS);
    }
    let new = free_slot(me.quiet(), false).ok_or(Errno::EAGAIN)?;
    let is_full = has_all_threads(me.quiet(), own.home().get())
        || is_at_limit(me.quiet())
        || !limits::allow_one_more(me.quiet(), process);
    if is_full || !own.kill().is(None) {
        return Err(Errno::EAGAIN);
    }
    let slot = begin_row(me, new);
    let row = slot.row();
    let last = process.last_thread();
    let number = last.get().max(kernel::MAIN_THREAD) + 1;
    me.fill(new.field(Process::parent), None);
    // Nobody looks for a thread by these, but a number that is still in one of them is given to nobody else.
    me.fill_from(new.field(Process::group), row.pid());
    me.fill_from(new.field(Process::session), row.pid());
    me.fill(new.field(Process::worker), Lives::Nowhere);
    me.fill(new.field(Process::umask), kernel::FIRST_UMASK as u32);
    me.fill_from(new.field(Process::home), own.home());
    me.fill(new.field(Process::thread), number);
    me.fill(new.field(Process::version), version);
    me.fill_from(new.field(Process::blocked), own.blocked());
    me.fill_from(new.field(Process::next_thread), process.next_thread());
    me.set(process.next_thread(), Some(slot));
    me.add(process.threads(), 1);
    me.set(last, number);
    Ok((slot, number))
}

/// Keeps all other threads of the process where they are, because the caller copies their memory. False when another one already
/// does that. Whether they stand still is in the rows of the threads.
#[unsafe(no_mangle)]
pub extern "C" fn hold_threads(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let still = me.process.still();
        if !still.is(None) {
            return Ok::<_, Refusal>(false);
        }
        locked.set(still, Some(me.slot));
        // Without the lock, a thread says that it runs and then looks here. One of us sees the other.
        locked.confirm(still);
        Ok(true)
    })
    .into()
}
/// Lets the other threads go on, when it was the caller who held them.
#[unsafe(no_mangle)]
pub extern "C" fn release_threads(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let still = me.process.still();
        if still.is(Some(me.slot)) {
            locked.set(still, None);
            wake_threads(locked, me.thread.home().get());
        }
        Ok::<_, Refusal>(())
    })
    .into()
}
/// The caller runs no code of its program for now. Another thread may be waiting until all others stand still, and looks again then.
/// And its process may be one that was told to stop, and this the last thread that ran.
#[unsafe(no_mangle)]
pub extern "C" fn stood_still(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    // Without the lock, the caller has said that it runs no more before it looks here. Whoever holds or stops it sees one or the
    // other.
    let holder = me.process.still().load();
    if let Some(holder) = holder.filter(|holder| *holder != me.slot) {
        lock::wake_one(&mut outside, me.worker, holder);
    }
    if me.process.news().load() != Some(ChildNews::Stopping) {
        return Answer::DONE;
    }
    lock::with(&mut outside, me.worker, |locked| {
        stands_still(locked, me.thread.home().get());
        Ok::<_, Refusal>(())
    })
    .into()
}
