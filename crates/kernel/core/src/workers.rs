//! What a Worker that runs programs says about itself, so that others can choose one, and what the page tells it. Each of these is one
//! word that only one side writes, or a swap, so nobody takes the lock. How a Worker ends is in `burial`.
use crate::calls::{Caller, begin, worker_of};
use crate::long_times::count_time;
use abi::layout::{WorkerState, kernel};
use ground::Cut;
use ground::ids::{Slot, WorkerId};
use ground::lock::{self, bit_of};
use ground::tables::files::mask_words;
use ground::tables::global;
use ground::tables::processes::Process;

/// This Worker is ready for programs, unless it was told to stop while it started.
#[unsafe(no_mangle)]
pub extern "C" fn be_ready(caller: u32) {
    let state = worker_of(caller).row().state();
    state
        .without_lock()
        .replace(WorkerState::Off, WorkerState::Idle);
}
/// Whether others may give this Worker something to do. Whoever does so looks at that again under the lock.
#[unsafe(no_mangle)]
pub extern "C" fn set_idle(caller: u32, is_idle: i32) {
    let row = worker_of(caller).row();
    let (from, to) = if is_idle != 0 {
        let use_number = global::uses().without_lock().count(1);
        row.used().without_lock().put(use_number);
        (WorkerState::Busy, WorkerState::Idle)
    } else {
        (WorkerState::Idle, WorkerState::Busy)
    };
    // One that was told to stop is `Dead`, and stays it.
    row.state().without_lock().replace(from, to);
}
/// How many processes live in this Worker.
#[unsafe(no_mangle)]
pub extern "C" fn set_load(caller: u32, processes: u32) {
    worker_of(caller).row().load().without_lock().put(processes);
}
/// How many of them run or could run.
#[unsafe(no_mangle)]
pub extern "C" fn set_active(caller: u32, processes: u32) {
    let active = worker_of(caller).row().active();
    active.without_lock().put(processes);
}
/// This Worker says that there should be one with nothing to do, for whatever starts next.
#[unsafe(no_mangle)]
pub extern "C" fn set_spare(caller: u32, is_needed: u32) {
    worker_of(caller)
        .row()
        .spare()
        .without_lock()
        .put(is_needed);
}
/// Whether the thread that calls runs code of its program.
#[unsafe(no_mangle)]
pub extern "C" fn set_running(caller: u32, runs: i32) {
    let active = Caller::of(caller).thread.active();
    active.without_lock().store(runs != 0);
}
/// Programs have run for `worker` milliseconds in this Worker, and the thread that calls for `thread` hundredths of a millisecond.
/// Its process has so many `pages` of memory, or `NONE` when it has no memory here. `/proc` reads all of that, and who waits for a
/// child or asks for the processor's time.
#[unsafe(no_mangle)]
pub extern "C" fn ran(caller: u32, worker: u32, thread: f64, pages: i32) {
    let me = Caller::of(caller);
    // This one first, so that no process has ever run for longer than all Workers together.
    let ran = worker_of(caller).row().ran();
    ran.without_lock().put(worker);
    count_time(me.thread, thread as u64);
    if pages != kernel::NONE {
        me.process.pages().without_lock().put(pages as u32);
    }
}
/// The thread that calls sleeps from now on until its wake word is another than `seen`.
#[unsafe(no_mangle)]
pub extern "C" fn falls_asleep(caller: u32, seen: i32) {
    let asleep = Caller::of(caller).thread.asleep();
    asleep.without_lock().put(Process::asleep_at(seen));
}
/// It goes on, whether or not somebody has woken it.
#[unsafe(no_mangle)]
pub extern "C" fn wakes_up(caller: u32) {
    let asleep = Caller::of(caller).thread.asleep();
    asleep.without_lock().put(0);
}
/// Something outside the tables that the thread waits for has happened.
#[unsafe(no_mangle)]
pub extern "C" fn wake_thread(caller: u32) {
    let (me, mut outside) = begin(caller);
    lock::wake_one(&mut outside, me.worker, me.slot);
}
/// The next process here that another Worker has woken, or `NONE`. The search begins behind the row `behind` and comes back to that
/// one last. The mark is gone before anybody looks why the process was woken, so what happens after that brings a new one.
#[unsafe(no_mangle)]
pub extern "C" fn take_woken(caller: u32, behind: u32) -> i32 {
    let woken = worker_of(caller).row().woken();
    let behind = Slot::at(behind);
    let mut next = behind.index() / u32::BITS;
    let mut open = !(bit_of(behind) | (bit_of(behind) - 1));
    // The part where it begins comes once more at the end, with its other processes.
    for _ in 0..=mask_words() {
        let part = next;
        next = if part + 1 < mask_words() { part + 1 } else { 0 };
        let word = woken.at(part);
        let found = word.load() & open;
        open = u32::MAX;
        if found == 0 {
            continue;
        }
        let bit = found.trailing_zeros();
        word.without_lock().clear(1u32.wrapping_shl(bit));
        return (part * u32::BITS + bit) as i32;
    }
    kernel::NONE
}
/// The page sees this, and starts as many Workers as are missing, up to its limit.
#[unsafe(no_mangle)]
pub extern "C" fn demand_worker() {
    global::demand().without_lock().wake();
}
/// After a change that may have taken a process to its next program, which waits for a Worker with nothing to do.
pub fn demand_if_queued() {
    if !global::queued().is(0) {
        demand_worker();
    }
}

// What the page says

/// How many more Workers may come.
#[unsafe(no_mangle)]
pub extern "C" fn set_room(workers: u32) {
    global::room().without_lock().store(workers);
}
/// Only this start of a Worker may touch the tables from now on. 0 is no start at all.
#[unsafe(no_mangle)]
pub extern "C" fn allow(worker: u32, birth: i32) {
    let row = WorkerId::at(worker).row();
    row.birth().without_lock().store(birth);
}
