//! `exec`: a process goes on with another program. JavaScript finds the file and compiles it. With one thread the process begins
//! the program at once, and with more once all of them have left the one before.
use crate::calls::begin;
use crate::commands::Name;
use crate::ends::{can_drop, dismiss, drop_from, end_process, finish_closing, put_descriptor};
use crate::jobs::{Request, can_leave_file, place, place_in, set_job};
use crate::long_times::{set_time, time_of};
use crate::memories::free_memory;
use crate::proc;
use crate::signals::settle;
use abi::layout::{Job, LongTime, kernel};
use abi::times::Moment;
use abi::{Answer, Refusal};
use ground::Cut;
use ground::ids::{Owner, Slot, WorkerId};
use ground::lock::{self, Locked, Quiet};
use ground::tables::area::Side;
use ground::tables::files::Descriptor;
use ground::tables::processes::{Command, Lives, Process, Reason, SignalSet, Status};
use ground::word::Named;

/// What a program that begins doesn't get from the one before: descriptors that close with `exec`, and handlers of signals.
#[unsafe(no_mangle)]
pub extern "C" fn prepare_exec(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        if !can_begin(locked.quiet(), me.process) {
            return Err(Refusal::NotHere);
        }
        begin_program(locked, me.process);
        settle(locked, me.process);
        Ok(())
    })
    .into()
}
fn can_begin(quiet: Quiet, process: &Process) -> bool {
    let mut closing = (0..process.fd_high().get())
        .filter_map(|fd| process.fds().at(fd).get())
        .filter(|descriptor| descriptor.closes_with_exec());
    can_drop(quiet, process.closing().get())
        && closing.all(|descriptor| can_drop(quiet, Some(descriptor.file())))
}
/// Each step leaves whole tables and is over with its savepoint, so that the list of what to undo stays short.
fn begin_program(me: Locked, process: &Process) {
    // A Worker that was ended in the middle of this has taken the file from its descriptor, so the loop doesn't find it.
    finish_closing(me, process);
    me.savepoint();
    for fd in 0..process.fd_high().get() {
        let place = process.fds().at(fd);
        if place.get().is_some_and(Descriptor::closes_with_exec) {
            put_descriptor(me, process, place, None);
            me.savepoint();
        }
    }
    me.set(process.caught(), SignalSet::NONE);
    me.set(process.critical(), 0);
    me.set(process.suspended(), false);
    me.set(process.taken(), None);
    me.set(process.last_thread(), 0);
    me.add(process.executed(), 1);
}

/// The program that the process begins has been read, so its file closes.
#[unsafe(no_mangle)]
pub extern "C" fn close_program(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let program = me.thread.program();
    if program.is(None) {
        return Answer::DONE;
    }
    lock::with(&mut outside, me.worker, |locked| {
        if !can_drop(locked.quiet(), program.get()) {
            return Err(Refusal::NotHere);
        }
        drop_from(locked, program);
        Ok(())
    })
    .into()
}

/// The process goes on with another program as soon as all of its threads have left this one, in the Worker `only`, or with -1 in
/// any that can start it. For `/proc` its path and its arguments are on the stage, see `name_program`. Answers false, with nothing
/// changed, when it ends or when another thread was first.
#[unsafe(no_mangle)]
pub extern "C" fn replace(
    caller: u32,
    only: i32,
    kind: i32,
    program: i32,
    block: u32,
    value: i32,
    bytes: u32,
    arena: i32,
    from: i32,
    path_bytes: u32,
    argument_bytes: u32,
) -> Answer {
    let (me, mut outside) = begin(caller);
    let request = Request::new(kind, program, block, value, bytes, arena, from);
    lock::with(&mut outside, me.worker, |locked| {
        let (own, process) = (me.thread, me.process);
        let request = request?;
        if !own.kill().is(None) {
            return Ok(false);
        }
        if !can_leave_file(locked.quiet(), process, request) {
            return Err(Refusal::NotHere);
        }
        let home = own.home().get();
        set_job(locked, home, request, own);
        locked.set(process.job(), Job::None);
        locked.set(process.after(), request.kind);
        let only = WorkerId::from_word(only.wrapping_add(1));
        locked.set(process.after_in(), only);
        locked.set(process.after_mask(), own.blocked().get());
        set_time(locked, process, LongTime::Exec, time_of(own, LongTime::Cpu));
        // The program goes on as this thread, so what waits for it alone goes with it. For all others it is lost.
        let waiting = process.shared().get().and(own.pending().get());
        locked.set(process.shared(), waiting);
        name_program(locked.quiet(), me.worker, home, path_bytes, argument_bytes);
        dismiss(locked, home, Status::NONE, Reason::Leaving);
        Ok(true)
    })
    .into()
}
/// All threads have left for the program that is in the row of the process.
pub fn go_on(me: Locked, home: Slot, after: Job, now: Moment) {
    let row = home.row();
    // If this Worker is ended before it is through, whoever buries it goes on from here.
    me.set(row.worker(), Lives::from(me.worker()));
    // Closing its files can send it a signal, and that must not end it once more in the middle of this.
    me.set(row.first_left(), false);
    me.savepoint();
    begin_program(me, row);
    // Such a signal has ended it, so nothing follows.
    if row.after().is(Job::None) {
        return end_process(me, home, row.exit().get().unwrap_or(Status::NONE));
    }
    free_memory(me, home);
    count_as_first(me, row);
    me.set(row.after(), Job::None);
    me.set(row.exit(), None);
    me.set(row.kill(), None);
    // `replace` has put the own ones of the thread that goes on to those of the process.
    me.set(row.pending(), SignalSet::NONE);
    me.set(row.blocked(), row.after_mask().get());
    me.set(row.thread(), kernel::MAIN_THREAD);
    // What waited for a handler of the program before has none now.
    settle(me, row);
    me.set(row.job(), after);
    match row.after_in().get() {
        Some(only) => place_in(me, home, only),
        None => place(me, home, now),
    }
}

/// The program goes on with the time of the thread that called `exec`, as that thread. The process has run as long as before.
fn count_as_first(me: Locked, process: &Process) {
    let own = time_of(process, LongTime::Exec);
    let others = time_of(process, LongTime::Cpu).wrapping_sub(own);
    let past = time_of(process, LongTime::Past).wrapping_add(others);
    set_time(me, process, LongTime::Past, past);
    set_time(me, process, LongTime::Cpu, own);
    set_time(me, process, LongTime::Exec, 0);
}

/// What `/proc` tells about the program. The name is on the stage with zeros behind it, then the path, and then the arguments with
/// a zero after each. What does not fit is cut off.
#[unsafe(no_mangle)]
pub extern "C" fn runs(caller: u32, path_bytes: u32, argument_bytes: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        name_program(
            locked.quiet(),
            me.worker,
            me.thread.home().get(),
            path_bytes,
            argument_bytes,
        );
        Ok::<_, Refusal>(())
    })
    .into()
}
/// The path becomes that of the file to which it leads now, as on Linux, where a process keeps the file itself. What it says may
/// mean something else to whoever reads it later, as `/proc/self/exe` does, or lead elsewhere by then. It stays as it is when it
/// leads nowhere, or when the other one has no room.
///
/// Readers take no lock, and the sequence word is odd while the row changes. One that was cut short left it odd.
#[inline(never)]
fn name_program(quiet: Quiet, worker: Owner, home: Slot, path_bytes: u32, argument_bytes: u32) {
    let (area, row) = (worker.area(), home.command());
    let (stage, aside) = (area.stage(), area.aside());
    // The walk and the text of the path go over what is on the stage.
    let name = Name(stage.long(0), stage.long(size_of::<u64>() as u32));
    let given = aside.part(0, path_bytes.min(Command::TEXT_BYTES));
    given.take(stage.part(Command::NAME_BYTES, given.len()));
    let arguments = aside.part(Command::TEXT_BYTES, argument_bytes.min(Command::TEXT_BYTES));
    arguments.take(stage.part(Command::NAME_BYTES + path_bytes, arguments.len()));
    area.path(Side::First)
        .take(stage.part(Command::NAME_BYTES, path_bytes));
    let path = match proc::say_program(quiet, worker, home, path_bytes) {
        Some(bytes) if bytes <= Command::TEXT_BYTES => stage.part(0, bytes),
        _ => given,
    };
    let arguments = arguments.part(0, arguments.len().min(Command::TEXT_BYTES - path.len()));

    let seq = row.seq().without_lock();
    seq.store(row.seq().get() | 1);
    let [first, last] = row.name();
    first.without_lock().put(name.0 as i64);
    last.without_lock().put(name.1 as i64);
    let text = row.text(path.len() + arguments.len());
    text.take(path);
    text.part(path.len(), arguments.len()).take(arguments);
    row.path_bytes().without_lock().put(path.len());
    row.argument_bytes().without_lock().put(arguments.len());
    seq.add_one();
}
