//! `fork`: a row for the child, with what it has from its parent. Its memory and its instance are JavaScript's to copy.
use crate::calls::{Caller, begin};
use crate::limits;
use crate::memory_groups::group_of;
use crate::proc;
use crate::signals::{for_child, rows_in_use, wake_threads, will_end};
use abi::layout::{Errno, Over, ProcessState, SocketState, kept_rows, kernel};
use abi::{Answer, Refusal};
use ground::Cut;
use ground::free::Fresh;
use ground::ids::{FileId, ProcId, Slot, SocketId, TerminalId, WorkerId};
use ground::lock::{self, Locked, Quiet};
use ground::tables::global;
use ground::tables::processes::{Command, Controls, Gid, Lives, Pid, Process, Uid};

/// The child's row, or a negative errno. It runs in the caller's own Worker until JavaScript moves it. `now` is when it begins.
#[unsafe(no_mangle)]
pub extern "C" fn fork(caller: u32, now: f64) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        // Its memory is not its own, so nobody can copy it.
        if group_of(me.process).is_some() {
            return Err(Errno::ENOSYS.into());
        }
        let slot = make_child(locked, me)?;
        crate::mappings::fork::inherit(locked, me, slot)?;
        be_born(Some(me.slot), slot, now);
        Ok::<Slot, Refusal>(slot)
    })
    .into()
}
#[inline(always)]
pub fn make_child(me: Locked, caller: Caller) -> Result<Slot, Errno> {
    let (own, from) = (caller.thread, caller.process);
    let new = free_slot(me.quiet(), from.is_page().get()).ok_or(Errno::EAGAIN)?;
    // Whoever is told to end gets no child any more, as on Linux. A child would outlive the signal that was for its parent.
    let may_run = !is_at_limit(me.quiet()) && limits::allow_one_more(me.quiet(), from);
    if !own.kill().is(None) || will_end(caller) || !may_run {
        return Err(Errno::EAGAIN);
    }
    let slot = begin_row(me, new);
    me.fill(new.field(Process::parent), Some(own.home().get()));
    me.fill_from(new.field(Process::group), from.group());
    me.fill(new.field(Process::home), slot);
    me.fill(new.field(Process::thread), kernel::MAIN_THREAD);
    me.fill_from(new.field(Process::worker), own.worker());
    fill_as_parent(me, new, from);
    limits::hand_down(me, new, from);
    // The thread that called is the first one of the child, and libc names it so. But its locks still know it by the number
    // that it had, so no other thread of the child gets that.
    me.fill_from(new.field(Process::blocked), own.blocked());
    me.fill_from(new.field(Process::critical), own.critical());
    me.fill(new.field(Process::shared), for_child(caller));
    let directory = from.cwd().get();
    me.fill(new.field(Process::cwd), directory);
    refer(me, directory);
    let high = from.fd_high().get();
    me.fill(new.field(Process::fd_high), high);
    for fd in 0..high {
        let descriptor = from.fds().at(fd).get();
        if let Some(open) = descriptor {
            me.fill(new.field(|row| row.fds().at(fd)), descriptor);
            refer(me, Some(open.file()));
        }
    }
    if let Some(app) = from.app().get() {
        // Written down, because whoever looks for all of an app doesn't ask whether a row is in use.
        me.set(slot.row().app(), Some(app));
        me.add(app.row().left(), 1);
    }
    Ok(slot)
}
/// The agent of the page, or of a Worker in a test, which starts the first program and reads its output. Its row, or `EAGAIN`.
#[unsafe(no_mangle)]
pub extern "C" fn create_host(caller: u32, uid: i32, gid: i32, mask: u32, now: f64) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let new = free_slot(locked.quiet(), true).ok_or(Errno::EAGAIN)?;
        let slot = begin_leader(locked, new, None, mask);
        locked.fill(new.field(Process::worker), Lives::from(me.worker));
        locked.fill(new.field(Process::uid), Uid(uid));
        locked.fill(new.field(Process::gid), Gid(gid));
        locked.fill(new.field(Process::is_page), true);
        be_born(None, slot, now);
        Ok::<Slot, Refusal>(slot)
    })
    .into()
}
/// A process with a group and a session of its own.
#[inline(always)]
pub fn begin_leader(me: Locked, new: Fresh<Slot>, parent: Option<Slot>, mask: u32) -> Slot {
    let slot = begin_row(me, new);
    let pid = slot.row().pid();
    me.fill(new.field(Process::parent), parent);
    me.fill_from(new.field(Process::group), pid);
    me.fill_from(new.field(Process::session), pid);
    me.fill(new.field(Process::worker), Lives::Nowhere);
    me.fill(new.field(Process::umask), mask);
    me.fill(new.field(Process::home), slot);
    me.fill(new.field(Process::thread), kernel::MAIN_THREAD);
    slot
}
/// Takes a free row for a process or a thread, with zeros in it and a number that nobody else has.
#[inline(always)]
pub fn begin_row(me: Locked, new: Fresh<Slot>) -> Slot {
    let slot = new.id();
    let pid = new_pid(me);
    new.clear(me.quiet());
    me.fill(new.field(Process::pid), pid);
    me.set(slot.row().state(), ProcessState::Running);
    if slot.index() >= global::proc_high().get() {
        me.set(global::proc_high(), slot.index() + 1);
    }
    slot
}
/// What a child has from the process that it is a child of. All other fields begin as zero, or are set in `make_child`.
#[inline(always)]
fn fill_as_parent(me: Locked, to: Fresh<Slot>, from: &Process) {
    macro_rules! fill {
        ($($field:ident)+) => { $(me.fill_from(to.field(Process::$field), from.$field());)+ };
    }
    fill! {
        umask last_thread caught ignored no_child_wait no_child_stop session terminal file_limit file_limit_hard uid gid gateway pages
    }
}
/// One more has an open file.
#[inline(always)]
pub fn refer(me: Locked, file: Option<FileId>) {
    if let Some(file) = file {
        me.add(file.row().refs(), 1);
    }
}
/// Its parent will never ask for it. Another thread of that may wait for a child by now, and this may have been the last one.
#[unsafe(no_mangle)]
pub extern "C" fn forget_child(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let parent = me.thread.parent().get();
        locked.set(me.thread.parent(), None);
        if let Some(parent) = parent {
            wake_threads(locked, parent);
        }
        Ok::<_, Refusal>(())
    })
    .into()
}

/// The last rows are for the page.
#[inline(always)]
pub fn free_slot(quiet: Quiet, is_for_page: bool) -> Option<Fresh<Slot>> {
    let kept = if is_for_page {
        0
    } else {
        kept_rows::PROCS as u32
    };
    Slot::first(Slot::count() - kept).find_map(|slot| Fresh::of(quiet, slot))
}
#[inline(always)]
pub fn is_at_limit(quiet: Quiet) -> bool {
    if !global::over().is(Over::No) {
        return true;
    }
    let limit = global::process_limit().get();
    let programs = || {
        rows_in_use(quiet)
            .filter(|slot| is_program(slot.row()))
            .count() as u32
    };
    limit != 0 && programs() >= limit
}
/// Worker 0 is the page's own.
fn is_program(row: &Process) -> bool {
    let is_running = row.state().is(ProcessState::Running);
    is_running && !row.worker().is(Lives::In(WorkerId::at(0)))
        || row.state().is(ProcessState::Ready)
}

/// As on Linux, the numbers begin again after the last one, and those that a process, a group, a session or a terminal still
/// has are left out. So are those that an open file of `/proc` is about: it says that its process is gone, and never tells about
/// another one. On Linux such a file knows its process by more than the number. And so are those that a socket remembers.
#[inline(always)]
fn new_pid(me: Locked) -> Pid {
    let next = global::next_pid();
    let mut pid = if next.is(Pid(0)) {
        FIRST_PID
    } else {
        next.get()
    };
    while global::pids_again().get() && is_pid_taken(me.quiet(), pid) {
        pid = after(pid);
    }
    if pid == LAST_PID {
        me.set(global::pids_again(), true);
    }
    me.set(next, after(pid));
    pid
}
const FIRST_PID: Pid = Pid(kernel::FIRST_PID);
const LAST_PID: Pid = Pid(kernel::LAST_PID);
/// Every process has a directory in `/proc`.
const _: () = assert!(LAST_PID.0 as u32 + 1 == ProcId::PIDS);
#[inline(always)]
fn after(pid: Pid) -> Pid {
    if pid == LAST_PID {
        FIRST_PID
    } else {
        Pid(pid.0 + 1)
    }
}
#[inline(never)]
fn is_pid_taken(quiet: Quiet, pid: Pid) -> bool {
    Slot::first(global::proc_high().get()).any(|slot| has_number(slot.row(), pid))
        || is_in_foreground(pid)
        || proc::has_open(quiet, pid)
        || is_peer(pid)
}
/// Whoever accepts a connection asks later which process has made it, and that may have ended. The socket knows it only by its
/// number, as long as somebody has the row.
fn is_peer(pid: Pid) -> bool {
    SocketId::first(SocketId::MOST)
        .map(SocketId::row)
        .any(|row| row.peer_pid().is(pid) && !row.state().is(SocketState::Free))
}
fn has_number(row: &Process, pid: Pid) -> bool {
    // The leader of a session that lost its terminal still ends the group that was in its foreground.
    let is_kept = row.pid().is(pid)
        || row.group().is(pid)
        || row.session().is(pid)
        || row.terminal().is(Controls::Lost(pid))
        || row.app().get().is_some_and(|app| app.row().first().is(pid));
    is_kept && !row.state().is(ProcessState::Free)
}
/// A terminal keeps the group in its foreground also when all of that group have ended, until its session names another.
fn is_in_foreground(group: Pid) -> bool {
    TerminalId::first(TerminalId::MOST)
        .map(TerminalId::row)
        .any(|row| row.is_used().get() && row.foreground().is(group))
}

/// What `/proc` tells about it: a new process runs what its parent does, until `exec`, and has the name of the thread that made
/// it. Without a `maker` it runs nothing. Readers take no lock, and the sequence word is odd while the row changes. Nobody else
/// writes the row, because the process has not begun.
#[inline(always)]
pub fn be_born(maker: Option<Slot>, slot: Slot, now: f64) {
    let row = slot.command();
    let seq = row.seq().without_lock();
    seq.store(row.seq().get() | 1);
    row.started().without_lock().put(now);
    match maker {
        Some(maker) => {
            let from = maker.row().home().get().command();
            row.named(from.used().len()).take(from.used());
            take_name(slot, maker);
        }
        None => row.named(Command::HEAD_BYTES).clear(),
    }
    seq.add_one();
}
/// The same for a thread, which has a name and a start of its own. For all else, `/proc` looks at its process.
#[inline(always)]
pub fn begin_thread(maker: Slot, slot: Slot, now: f64) {
    let row = slot.command();
    let seq = row.seq().without_lock();
    seq.store(row.seq().get() | 1);
    row.started().without_lock().put(now);
    take_name(slot, maker);
    seq.add_one();
}
#[inline(always)]
fn take_name(slot: Slot, maker: Slot) {
    let name = maker.command().named(Command::NAME_BYTES);
    slot.command().named(Command::NAME_BYTES).take(name);
}
