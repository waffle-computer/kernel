//! `exit` and `wait`: a thread leaves, its process ends with the last one, and the parent collects it.
use crate::alarms::pass_alarm_on;
use crate::apps::leave_app;
use crate::calls::{Behind, Caller, begin, is_stored};
use crate::epoll;
use crate::exec::go_on;
use crate::fifos;
use crate::files::{Dropped, is_leaving};
use crate::first::end_system;
use crate::futexes::stop_waiting;
use crate::groups::leave_groups;
use crate::locks;
use crate::long_times::{add_time, time_of};
use crate::memories::free_memory;
use crate::memory_groups::{self, Writer};
use crate::notices;
use crate::pipes::close_end;
use crate::process_files::{self, tell_of_life};
use crate::signals::{
    pass_on, release, rows_in_use, send, stands_still, status_of, threads_of, wake_threads,
};
use crate::sockets;
use crate::terminals;
use crate::waits::wait_alone;
use crate::watches::drop_all_of;
use abi::layout::{
    ChildNews, Errno, FileKind, Job, Life, LongTime, Over, ProcessState, WaitFor, wait_event,
    wait_how,
};
use abi::times::Moment;
use abi::{Answer, Numbered, Refusal, Reply, Stop};
use ground::Cut;
use ground::ids::{BlockId, FileId, HandleId, Node, Slot};
use ground::lock::{self, Locked, Outside, Quiet};
use ground::tables::area::Loaded;
use ground::tables::files::{BlockOwner, Descriptor, KeptText};
use ground::tables::global;
use ground::tables::processes::{Controls, Lives, Pid, Process, Reason, Signal, SignalSet, Status};
use ground::tables::store::head;
use ground::word::{OrZero, Word};

/// The program of a thread is over. With `THREAD_OVER` only the thread is, or else its whole process, unless that goes on with
/// another program. Answers whether nobody is there to start that one. `NotHere` when something in it is for TypeScript, and then
/// nothing has changed.
#[unsafe(no_mangle)]
pub extern "C" fn end(caller: u32, status: i32, now: Moment) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        if !can_leave(locked.quiet(), me.slot) {
            return Err(Refusal::NotHere);
        }
        leave(locked, me.slot, Status::from_number(status), now);
        Ok(me.process.state().is(ProcessState::Ready))
    })
    .into()
}

// What may end with it. All of that is asked before the first change, because nothing may fail after it.

/// What this module does not do yet: open files that JavaScript still looks after.
pub fn can_leave(quiet: Quiet, slot: Slot) -> bool {
    let thread = slot.row();
    let home = thread.home().get();
    let files = closing_of(home.row());
    can_drop(quiet, thread.uses().get())
        && can_drop(quiet, thread.uses_too().get())
        && files != Closing::NotHere
        && (!may_signal(home, files) || can_all_end(quiet))
}
/// Whether these processes can be sent a signal here. Most only hear of it, but see `can_all_end`.
#[inline(always)]
pub fn can_signal(quiet: Quiet, mut homes: impl Iterator<Item = Slot>) -> bool {
    !homes.any(|home| home.row().first_left().get()) || can_all_end(quiet)
}
/// Whether the end of a process sends a signal to anybody but its parent: SIGHUP to stopped groups that nobody looks after any
/// more, and to those of its terminal, and the end of number 1 sends SIGKILL to everybody. That is seldom.
#[inline(always)]
fn may_signal(home: Slot, files: Closing) -> bool {
    let process = home.row();
    files == Closing::HangsUp
        || !global::stopped().is(0)
        || global::first().is(Some(home))
        || terminals::leads(process) && !process.terminal().is(Controls::Nothing)
}
/// Whether anybody can be sent a signal here. A process whose first thread has left, and whose others have not begun, ends right
/// where somebody sends it a deadly one. And that end can send others one.
#[inline(never)]
pub fn can_all_end(quiet: Quiet) -> bool {
    for slot in rows_in_use(quiet) {
        let row = slot.row();
        let may_end_here = !row.state().is(ProcessState::Free) && row.first_left().get();
        if may_end_here && closing_of(row) == Closing::NotHere {
            return false;
        }
    }
    true
}
/// What it means that somebody lets go of open files.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Closing {
    /// One of them is for TypeScript.
    NotHere,
    Quiet,
    /// A terminal may be hung up, and that sends signals.
    HangsUp,
}
/// The same for all files of a process.
fn closing_of(process: &Process) -> Closing {
    if closing(process.cwd().get()) == Closing::NotHere
        || closing(process.program().get()) == Closing::NotHere
    {
        return Closing::NotHere;
    }
    let mut all = closing(process.closing().get());
    if all == Closing::NotHere {
        return all;
    }
    for fd in 0..process.fd_high().get() {
        match closing(process.fds().at(fd).get().map(Descriptor::file)) {
            Closing::NotHere => return Closing::NotHere,
            Closing::Quiet => {}
            Closing::HangsUp => all = Closing::HangsUp,
        }
    }
    all
}
/// The same for one, whoever else has it. There is nothing against closing none.
#[inline(always)]
fn closing(file: Option<FileId>) -> Closing {
    let Some(file) = file else {
        return Closing::Quiet;
    };
    let row = file.row();
    let handle = match Behind::of(row.kind().get()) {
        Behind::Pipe(_)
        | Behind::Terminal
        | Behind::Tty
        | Behind::Socket
        | Behind::Event
        | Behind::Timer
        | Behind::Signals
        | Behind::Watching
        | Behind::Process
        | Behind::Epoll => return Closing::Quiet,
        Behind::Master => return Closing::HangsUp,
        Behind::Store => row.handle().get(),
        Behind::Fifo => row.name().get(),
        Behind::Elsewhere => return Closing::NotHere,
    };
    let Some(handle) = handle else {
        return Closing::NotHere;
    };
    let stays = match handle.row().node().get() {
        Some(Node::Stored(inode)) => !is_leaving(inode.row()),
        Some(Node::Computed(_)) => true,
        None => false,
    };
    if stays && handle.row().flock().is(0) {
        Closing::Quiet
    } else {
        Closing::NotHere
    }
}
/// Whether an open file can close here.
#[inline(always)]
pub fn can_drop(quiet: Quiet, file: Option<FileId>) -> bool {
    match closing(file) {
        Closing::NotHere => false,
        Closing::Quiet => true,
        Closing::HangsUp => can_all_end(quiet),
    }
}
/// The same when no other closes in the same change, so that a file which goes with its last holder stays as long as there is
/// another. Whoever lets go of it cannot have locks on it.
#[inline(always)]
pub fn can_drop_alone(quiet: Quiet, file: FileId) -> bool {
    Dropped::of(quiet, file).is_ok() || can_drop(quiet, Some(file))
}
/// What an open file gives up in steps before the last one who has it lets go. There may be more of it than one change can take,
/// so each step has its savepoint, and whoever is cut short leaves a file that somebody still has.
#[inline(always)]
fn empty(me: Locked, file: FileId, behind: &Behind) {
    let row = file.row();
    if !row.watches().is(0) {
        drop_all_of(me, file);
    }
    match behind {
        Behind::Epoll => epoll::empty(me, row.epoll().get()),
        Behind::Watching => notices::empty(me, row.inotify().get()),
        _ => {}
    }
}
/// One less has an open file. The last one closes it, after `empty`. `can_drop` has said that this is possible here.
#[inline(never)]
pub fn drop_file(me: Locked, file: FileId) {
    let row = file.row();
    let behind = Behind::of(row.kind().get());
    locks::reference_dropped(me, file);
    if let Behind::Store = behind {
        return drop_stored(me, file);
    }
    me.add_hot(row.refs(), -1);
    if row.refs().is(0) {
        close_file(me, file, behind);
    }
}
/// Closes an open file that nobody has any more. A Worker was lost before it was through with that.
pub fn close_orphan(me: Locked, file: FileId) {
    if !global::locks().is(0) {
        locks::closed(me, file);
    }
    match Behind::of(file.row().kind().get()) {
        Behind::Store => drop_stored(me, file),
        behind => {
            empty(me, file, &behind);
            close_apart(me, file, behind);
        }
    }
}
// Not inlined, because the compiler would make one store of the last ones of both arms, and that one would have no line of its own.
#[inline(never)]
fn close_apart(me: Locked, file: FileId, behind: Behind) {
    close_file(me, file, behind);
}
#[inline(always)]
fn close_file(me: Locked, file: FileId, behind: Behind) {
    let row = file.row();
    match behind {
        Behind::Event => me.set(row.event().get().row().is_used(), false),
        Behind::Timer => me.set(row.timer().get().row().is_used(), false),
        Behind::Signals => me.set(row.signals().get().row().is_used(), false),
        Behind::Epoll => epoll::close(me, row.epoll().get()),
        Behind::Watching => notices::close(me, row.inotify().get()),
        Behind::Process => process_files::close(me, row.process().get()),
        Behind::Pipe(_)
        | Behind::Terminal
        | Behind::Tty
        | Behind::Master
        | Behind::Socket
        | Behind::Fifo => {}
        // The first has gone above, and `can_drop` lets no other come here.
        Behind::Store | Behind::Elsewhere => ground::trap(),
    }
    me.set_hot(row.kind(), FileKind::Free);
    match behind {
        Behind::Pipe(end) => close_end(me, row.pipe().get(), end),
        Behind::Socket => sockets::close(me, row.socket().get()),
        Behind::Fifo => {
            fifos::closed(me, file);
            release_handle(me, row.name().get());
        }
        Behind::Tty => terminals::close_slave(me, row.terminal().get()),
        Behind::Master => terminals::close_master(me, row.terminal().get()),
        _ => {}
    }
    me.fill(global::file_hint(), file);
}
/// Whether `file` can close here, and what somebody has left who was cut short.
#[inline(always)]
pub fn can_close(quiet: Quiet, process: &Process, file: Option<FileId>) -> bool {
    can_drop(quiet, file) && can_drop(quiet, process.closing().get())
}
/// Puts `next` in the place of a descriptor of the process, and closes what was there. Every descriptor that closes goes through
/// here, with `close`, `dup2`, `exec` or the end of a process, but for the short way in `files.rs`. `can_close` has said yes.
///
/// In one step the number leads to the new file, that has its holder, and the row of the process says what is still to be closed.
/// So no other thread finds the number empty. The rest may take many steps. If this Worker ends between two of them, whoever ends
/// the process or begins its next program goes on from the row.
pub fn put_descriptor(
    me: Locked,
    process: &Process,
    place: &Word<OrZero<Descriptor>>,
    next: Option<Descriptor>,
) {
    finish_closing(me, process);
    let old = place.get();
    if let Some(next) = next {
        me.add(next.file().row().refs(), 1);
    }
    me.set(place, next);
    if let Some(old) = old {
        me.set(process.closing(), Some(old.file()));
        me.savepoint();
        finish_closing(me, process);
    }
}
/// What a process gives up with a descriptor goes here, before the file loses its holder. It has to do no harm when it is done
/// again. What ends with the file itself goes into `drop_file`: a file without holders that isn't free is closed by whoever clears
/// up after this Worker.
pub fn finish_closing(me: Locked, process: &Process) {
    if let Some(file) = process.closing().get() {
        locks::descriptor_closed(me, process.pid().get(), file);
    }
    drop_from(me, process.closing());
}
/// As `close` does it. The words written down before it stay so.
#[inline(always)]
fn drop_stored(me: Locked, file: FileId) {
    let Ok(dropped) = Dropped::of(me.quiet(), file) else {
        return drop_computed(me, file);
    };
    if let Some((handle, inode)) = dropped.last() {
        notices::tell_closing(me, handle, inode);
    }
    dropped.go(&mut me.notes());
}
/// The last holder of a file of `/proc` lets go of it, and of the text that it may keep.
#[inline(never)]
fn drop_computed(me: Locked, file: FileId) {
    let row = file.row();
    let handle = row.handle().get();
    let node = handle.and_then(|handle| handle.row().node().get());
    let Some(Node::Computed(_)) = node else {
        ground::trap();
    };
    if row.kind().is(FileKind::Computed)
        && let KeptText::In(block) = row.text().get()
    {
        me.set(block.owner(), None);
        me.add(global::blocks(), -1);
    }
    release_handle(me, handle);
    // An orphan has had none.
    me.set(row.refs(), 0);
    me.set(row.kind(), FileKind::Free);
    me.fill(global::file_hint(), file);
}
/// The store forgets an open file that has more to give back than its handle. No inode counts how often one of `/proc` is open.
#[inline(never)]
pub fn release_handle(me: Locked, handle: Option<HandleId>) {
    let Some(handle) = handle else {
        ground::trap();
    };
    let opened = handle.row().node();
    if let Some(Node::Stored(inode)) = opened.get() {
        notices::tell_closing(me, handle, inode);
        me.add(inode.row().opens(), -1);
    }
    me.set(opened, None);
    me.set(handle.row().next(), head().handle_free().get());
    me.set(head().handle_free(), Some(handle));
}

// Leaving

/// The process is over when its last thread has left, so nobody runs in its memory any more.
pub fn leave(me: Locked, slot: Slot, status: Status, now: Moment) {
    let row = slot.row();
    let home = row.home().get();
    let process = home.row();
    // Its next program may have to wait for the Worker of this thread, so with one it is written down that this thread has left.
    let is_over = slot == home && row.threads().is(0) && row.after().is(Job::None);
    // If this Worker is ended before it is through, whoever buries it goes on from here, and the parent hears the same.
    if is_over && row.exit().is(None) {
        me.set(row.exit(), Some(status));
    }
    terminals::end_call(me, slot);
    drop_use(me, row, row.uses());
    drop_use(me, row, row.uses_too());
    // Its process may go on with another program, and that waits for nobody.
    locks::stop_waiting(me, slot);
    if is_over {
        return finish(me, home, status);
    }
    give_back(me, row, process);
    if status != Status::THREAD_OVER {
        dismiss(me, home, status, Reason::Leaving);
    }
    stop_waiting(me, row);
    me.set(row.active(), false);
    pass_on(me, home, SignalSet::ALL.without(row.blocked().get()));
    if slot == home {
        leave_first(me, row, status);
    } else {
        drop_thread(me, slot);
    }
    // A `fork` may be waiting until this one runs no more.
    if !process.still().is(None) {
        wake_threads(me, home);
    }
    finish_or_go_on(me, home, now);
    // It may be the last one that ran of a program that was told to stop.
    stands_still(me, home);
}
/// The thread leaves, and has taken a signal for its process whose handler has not begun. The next program gets it, if there is one.
#[inline(always)]
fn give_back(me: Locked, row: &Process, process: &Process) {
    let Some(taken) = row.taken().get() else {
        return;
    };
    me.set(row.taken(), None);
    if !process.after().is(Job::None) {
        let shared = process.shared();
        me.set(shared, shared.get().and(SignalSet::of(taken)));
    }
}
/// Whether no thread is left in it.
#[inline(always)]
fn has_left(process: &Process) -> bool {
    process.threads().is(0) && process.first_left().get()
}
/// What follows when no thread of a process is left: its end, or its next program.
pub fn finish_or_go_on(me: Locked, home: Slot, now: Moment) {
    let process = home.row();
    match process.after().get() {
        Some(Job::None) | None => finish_when_left(me, home),
        Some(after) if has_left(process) => {
            leave_for_next(me, home);
            // Somebody may still write into this row, or into the memory of the program before. Then the next one waits until `bury`
            // or `runner_gone`.
            if !memory_groups::has_writer(process, None) {
                go_on(me, home, after, now);
            }
        }
        Some(_) => {}
    }
}
/// The program that a process had is over, so it leaves its group before the next one begins, which may have to wait for that.
fn leave_for_next(me: Locked, home: Slot) {
    let row = home.row();
    if memory_groups::group_of(row).is_none() {
        return;
    }
    // If this Worker is ended before it is through, whoever buries it goes on from here.
    me.set(row.worker(), me.worker().into());
    memory_groups::leave_group(me, home);
    me.set(row.worker(), Lives::Nowhere);
}
/// Whoever takes the last thread away ends the process, when no other program follows.
pub fn finish_when_left(me: Locked, home: Slot) {
    if has_left(home.row()) {
        finish(me, home, Status::NONE);
    }
}
/// Nobody runs the program of this process any more. If this Worker is ended before it is through, whoever buries it goes on from here.
fn finish(me: Locked, home: Slot, status: Status) {
    let row = home.row();
    let told = row.exit().get();
    me.set(row.worker(), me.worker().into());
    // Closing its files can send it a signal, and that must not end it once more in the middle of this.
    me.set(row.first_left(), false);
    end_process(me, home, told.unwrap_or(status));
}
/// The row stays, because it is also the one of the process.
fn leave_first(me: Locked, row: &Process, status: Status) {
    me.set(row.first_left(), true);
    me.set(row.worker(), Lives::Nowhere);
    pass_alarm_on(me, row.home().get());
    if status == Status::THREAD_OVER {
        me.set(row.thread(), 0);
        me.set(row.blocked(), SignalSet::ALL);
    }
}
fn drop_thread(me: Locked, slot: Slot) {
    let row = slot.row();
    let home = row.home().get();
    let process = home.row();
    pass_alarm_on(me, slot);
    add_time(me, process, LongTime::Past, time_of(row, LongTime::Cpu));
    let Some(before) =
        threads_of(me.quiet(), home).find(|before| before.row().next_thread().is(Some(slot)))
    else {
        ground::trap();
    };
    me.set(before.row().next_thread(), row.next_thread().get());
    me.add(process.threads(), -1);
    unqueue(me, row);
    me.set(row.job(), Job::None);
    // Arguments that it reserved for a program, when the process ended first.
    free_blocks(me, slot);
    vacate(me, slot);
}
/// Tell all threads of a process to leave. The first reason counts. A signal still ends a process that was to run another
/// program.
pub fn dismiss(me: Locked, home: Slot, status: Status, why: Reason) {
    let row = home.row();
    let counts = is_reason(row, why);
    if counts {
        me.set(row.exit(), Some(status));
    }
    if counts && why != Reason::Leaving {
        me.set(row.after(), Job::None);
    }
    for slot in threads_of(me.quiet(), home) {
        let thread = slot.row();
        // Nobody has begun to run it.
        if slot != home && thread.state().is(ProcessState::Ready) {
            drop_thread(me, slot);
            continue;
        }
        let is_told = match thread.kill().get() {
            None => false,
            Some(Reason::Leaving) => true,
            Some(Reason::Signal(_)) => !counts,
        };
        if !is_told {
            me.set(thread.kill(), Some(why));
        }
        me.wake(slot);
    }
}
fn is_reason(row: &Process, why: Reason) -> bool {
    let is_signal = why != Reason::Leaving;
    row.exit().is(None) || is_signal && !row.after().is(Job::None)
}

// The end of a process

/// Each step leaves whole tables and is over with its savepoint, so that the list of what to undo stays short.
pub fn end_process(me: Locked, slot: Slot, status: Status) {
    let row = slot.row();
    unqueue(me, row);
    finish_closing(me, row);
    for fd in 0..row.fd_high().get() {
        let place = row.fds().at(fd);
        let Some(old) = place.get() else {
            continue;
        };
        if stays_open(row, old.file()) {
            locks::stays_open(me, slot, old.file());
        } else {
            put_descriptor(me, row, place, None);
        }
        me.savepoint();
    }
    drop_from(me, row.cwd());
    me.savepoint();
    drop_from(me, row.program());
    me.savepoint();
    me.set(row.job(), Job::None);
    free_memory(me, slot);
    // Blocks for a job, or reserved for one that was never handed over.
    free_blocks(me, slot);
    me.savepoint();
    me.set(row.status(), status);
    leave_groups(me, slot);
    release(me, row);
    terminals::leader_ends(me, slot);
    me.savepoint();
    let heir = heir_of(slot);
    for other in rows_in_use(me.quiet()) {
        let child = other.row();
        if child.state().is(ProcessState::Free) || !child.parent().is(Some(slot)) {
            continue;
        }
        me.set(child.parent(), heir.filter(|&heir| heir != other));
        if child.state().is(ProcessState::Zombie) {
            tell_parent_of_end(me, other);
        }
        me.savepoint();
    }
    leave_app(me, row);
    tell_parent_of_end(me, slot);
    if global::first().is(Some(slot)) && global::over().is(Over::No) {
        end_system(me, Over::Init, status);
    }
}
/// Whether an open file of this process or thread stays open when that ends. Its Worker was told to stop. It moves the position of
/// a file that only one process has without the lock, so it has to be gone before somebody else gets the file, or has it alone.
#[inline(always)]
fn stays_open(row: &Process, file: FileId) -> bool {
    !row.held_by().is(None) && is_stored(file.row().kind().get())
}
/// Lets go of what a call of this process or thread uses, unless that has to stay open.
pub fn drop_use(me: Locked, row: &Process, word: &Word<OrZero<FileId>>) {
    if !word.get().is_some_and(|file| stays_open(row, file)) {
        drop_from(me, word);
    }
}
/// The Worker of this process or thread was told to stop when it ended, and has stopped by now. So what stayed open closes, and
/// others can have the row.
pub fn let_go(me: Locked, slot: Slot, now: Moment) {
    let row = slot.row();
    for word in [row.uses(), row.uses_too()] {
        drop_from(me, word);
        me.savepoint();
    }
    // Its first thread is gone. Others may still run, or have asked for the next program.
    let goes_on = row.state().is(ProcessState::Running);
    let fds = if goes_on { 0 } else { row.fd_high().get() };
    for fd in 0..fds {
        let place = row.fds().at(fd);
        if let Some(old) = place.get() {
            me.set(place, None);
            drop_file(me, old.file());
            me.savepoint();
        }
    }
    memory_groups::writer_gone(me, slot, Writer::Worker);
    me.set(row.held_by(), None);
    if goes_on {
        finish_or_go_on(me, slot, now);
    }
    me.savepoint();
}
/// Lets go of the open file that a word names, if it names one. With the last one this may take several savepoints, and the word
/// names the file until they are over.
pub fn drop_from(me: Locked, word: &Word<OrZero<FileId>>) {
    let Some(file) = word.get() else {
        return;
    };
    if file.row().refs().is(1) {
        empty(me, file, &Behind::of(file.row().kind().get()));
    }
    me.set_hot(word, None);
    drop_file(me, file);
}
fn tell_parent_of_end(me: Locked, slot: Slot) {
    let row = slot.row();
    let Some(parent) = row.parent().get() else {
        return vacate(me, slot);
    };
    let above = parent.row();
    me.set(above.child_pid(), row.pid().get());
    me.set(above.child_status(), row.status().get());
    me.set(row.worker(), Lives::Nowhere);
    let is_unwanted = above.no_child_wait().get() || above.ignored().get().has(Signal::CHLD);
    if is_unwanted {
        vacate(me, slot);
    } else {
        me.set(row.state(), ProcessState::Zombie);
        tell_of_life(me, row.pid().get(), Life::Ended);
    }
    send(me, parent, Signal::CHLD);
    wake_threads(me, parent);
}
/// Who gets the children of `slot`, which is over: process number 1, if it still runs.
fn heir_of(slot: Slot) -> Option<Slot> {
    let first = global::first().get().filter(|&first| first != slot);
    if global::over().is(Over::No) {
        first
    } else {
        None
    }
}
/// The process or thread in `row` is about to go, and waits for a Worker no more.
fn unqueue(me: Locked, row: &Process) {
    if row.state().is(ProcessState::Ready) {
        me.add(global::queued(), -1);
    }
}
fn free_blocks(me: Locked, slot: Slot) {
    hand_over(me, BlockOwner::from(slot), None, 0, 0);
}
/// Gives blocks to somebody else, or to nobody, but for some that stay: so many from `kept` on.
pub fn hand_over(me: Locked, from: BlockOwner, to: Option<BlockOwner>, kept: u32, count: u32) {
    let mut given = 0;
    for block in BlockId::first(BlockId::count()) {
        let stays = block.index().wrapping_sub(kept) < count;
        if block.owner().is(Some(from)) && !stays {
            me.set(block.owner(), to);
            given += 1;
        }
    }
    if to.is_none() && given > 0 {
        me.add(global::blocks(), -given);
    }
}
/// The blocks of a process whose Worker is lost. Those of its next program stay.
pub fn give_up_blocks(me: Locked, slot: Slot, to: Option<BlockOwner>) {
    let row = slot.row();
    let (kept, count) = if row.after().is(Job::None) {
        (0, 0)
    } else {
        let bytes = row.job_bytes().get();
        (
            row.job_block().get().index(),
            bytes.div_ceil(BlockId::BYTES),
        )
    };
    hand_over(me, BlockOwner::from(slot), to, kept, count);
}
/// Nobody has this row any more.
fn vacate(me: Locked, slot: Slot) {
    let row = slot.row();
    me.set(row.state(), ProcessState::Free);
    // The row of a thread has a number of its own, for which nobody can have a descriptor.
    tell_of_life(me, row.pid().get(), Life::Gone);
    if !global::over().is(Over::No) {
        me.wake_system();
    }
    if slot.index() + 1 != global::proc_high().get() {
        return;
    }
    let last = Slot::first(slot.index()).rfind(|slot| !slot.row().state().is(ProcessState::Free));
    me.set(global::proc_high(), last.map_or(0, |slot| slot.index() + 1));
}

// Waiting for a child

/// What `waitid` may ask for besides the kind of events.
#[derive(Clone, Copy)]
struct Wait {
    /// Of the bits in `layout::wait_event`.
    events: i32,
    /// It does not wait when there is nothing to tell.
    returns: bool,
    /// The child stays as it is, to be told of again.
    keeps: bool,
}
impl Wait {
    /// With the bits in `layout::wait_how`.
    #[inline(always)]
    fn from_number(how: i32) -> Wait {
        Wait {
            events: how >> wait_how::EVENTS_SHIFT,
            returns: how & wait_how::RETURNS != 0,
            keeps: how & wait_how::KEEPS != 0,
        }
    }
    #[inline(always)]
    fn asks(self, event: i32) -> bool {
        self.events & event != 0
    }
}
/// Which children somebody waits for.
#[derive(Clone, Copy)]
enum Which {
    Any,
    Is(Pid),
    OfGroup(Pid),
}
impl Which {
    #[inline(always)]
    fn has(self, row: &Process) -> bool {
        match self {
            Which::Any => true,
            Which::Is(pid) => row.pid().is(pid),
            Which::OfGroup(group) => row.group().is(group),
        }
    }
}
/// What became of a child.
#[derive(Clone, Copy)]
struct Child {
    pid: Pid,
    status: Status,
    time: u64,
}
/// The two words of a [`Reply`] with the child's number, then its status and its [`time_with_children`]. All are 0 when there is
/// none yet.
#[unsafe(no_mangle)]
pub extern "C" fn wait_into(caller: u32, which: i32, id: i32, how: i32) -> Loaded {
    let (me, mut outside) = begin(caller);
    let result = wait_for(
        &mut outside,
        me,
        WaitFor::from_number(which),
        Pid(id),
        Wait::from_number(how),
    );
    let (pid, status, time) = match result {
        Ok(Some(Child { pid, status, time })) => (pid.0, status.number(), time),
        Ok(None) | Err(_) => (0, 0, 0),
    };
    let (answer, value) = Reply::from(result.map(|_| pid as u32)).words();
    let reply = me.area().reply();
    reply.at(0).put(answer.number());
    reply.at(1).put(value as i32);
    reply.at(2).put(status);
    me.area().child_time().put(time);
    reply.into()
}
/// Nothing when no child has anything to tell and the caller does not wait.
#[inline(always)]
fn wait_for(
    outside: &mut Outside,
    me: Caller,
    which: Option<WaitFor>,
    id: Pid,
    wait: Wait,
) -> Result<Option<Child>, Stop> {
    let which = match which.ok_or(Errno::EINVAL)? {
        WaitFor::Pid if id.0 <= 0 => return Err(Errno::EINVAL.into()),
        WaitFor::Group if id.0 < 0 => return Err(Errno::EINVAL.into()),
        WaitFor::Pid => Which::Is(id),
        WaitFor::Group if id == Pid(0) => Which::OfGroup(me.process.group().get()),
        WaitFor::Group => Which::OfGroup(id),
        WaitFor::Any => Which::Any,
    };
    lock::with(outside, me.worker, |locked| {
        let home = me.thread.home().get();
        let mut has_children = false;
        for slot in rows_in_use(locked.quiet()) {
            let row = slot.row();
            let state = row.state().get();
            if state == Some(ProcessState::Free) || !row.parent().is(Some(home)) || !which.has(row)
            {
                continue;
            }
            let is_over = state == Some(ProcessState::Zombie);
            // As on Linux: a child that is over counts for nobody who asks only about stopping and going on.
            if is_over && !wait.asks(wait_event::ENDED) {
                continue;
            }
            has_children = true;
            let Some(status) = (if is_over {
                Some(row.status().get())
            } else {
                news_of(row, wait)
            }) else {
                continue;
            };
            let child = Child {
                pid: row.pid().get(),
                status,
                time: time_with_children(locked.quiet(), slot),
            };
            if !wait.keeps {
                collect(locked, slot, me.process, is_over.then_some(child.time));
            }
            return Ok(Some(child));
        }
        if !has_children {
            return Err(Errno::ECHILD.into());
        }
        if wait.returns {
            return Ok(None);
        }
        // The end of a child moves the wake word also when nobody has said that they wait. So this word, read while the lock is
        // held, is all there is to it.
        Err(Stop::NotYet(wait_alone(me.slot)))
    })
}
/// Whether a child has stopped or gone on since its parent was last told.
#[inline(always)]
fn news_of(row: &Process, wait: Wait) -> Option<Status> {
    let news = row.news().get()?;
    let event = match news {
        ChildNews::None | ChildNews::Stopping => return None,
        ChildNews::Stopped => wait_event::STOPPED,
        ChildNews::Continued => wait_event::CONTINUED,
    };
    let signal = row.news_signal().get()?;
    if wait.asks(event) {
        Some(status_of(news, signal))
    } else {
        None
    }
}
/// How long a process and the children that it has waited for have run.
#[inline(always)]
fn time_with_children(quiet: Quiet, home: Slot) -> u64 {
    let row = home.row();
    let past = time_of(row, LongTime::Past) + time_of(row, LongTime::Children);
    threads_of(quiet, home).fold(past, |sum, slot| sum + time_of(slot.row(), LongTime::Cpu))
}
/// The parent has been told. A child that is over leaves it the time that it has run.
#[inline(always)]
fn collect(me: Locked, child: Slot, parent: &Process, time: Option<u64>) {
    let Some(time) = time else {
        return me.set(child.row().news(), ChildNews::None);
    };
    add_time(me, parent, LongTime::Children, time);
    vacate(me, child);
}
