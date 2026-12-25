//! What a Worker that runs programs says about itself, so that others can choose one, and what the page tells it. Each of these is one
//! word that only one side writes, or a swap, so nobody takes the lock. How a Worker ends is in `burial`.
use crate::calls::{Caller, worker_of};
use abi::layout::WorkerState;
use ground::ids::WorkerId;
use ground::tables::global;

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
/// The page sees this, and starts as many Workers as are missing, up to its limit.
#[unsafe(no_mangle)]
pub extern "C" fn demand_worker() {
    global::demand().without_lock().wake();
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
