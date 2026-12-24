//! The threads of a program, which know each other by numbers of their own.
use crate::calls::{Caller, begin};
use crate::signals::{send_to_thread, threads_of};
use abi::layout::Errno;
use abi::{Answer, Refusal};
use ground::ids::Slot;
use ground::lock::{self, Quiet};
use ground::tables::processes::{Process, Reason, Signal, SignalSet};
use ground::word::Named;

/// The number of a thread that is about to end. In a call it stands for the caller.
const NO_THREAD: i32 = 0;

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
        locked.set(row.thread(), NO_THREAD);
        locked.set(row.blocked(), SignalSet::ALL);
        locked.set(row.pending(), SignalSet::NONE);
        Ok(())
    })
    .into()
}
/// A program that is stopped takes what else would end it only once it goes on.
fn has_to_end(process: &Process, thread: &Process) -> bool {
    match thread.kill().get() {
        None => false,
        Some(Reason::Leaving | Reason::Signal(Signal::KILL)) => true,
        Some(Reason::Signal(_)) => process.stopped().is(None),
    }
}
