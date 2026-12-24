//! `exit` and `wait`: a thread leaves, its process ends with the last one, and the parent collects it.
use crate::calls::{Behind, Caller, begin, is_stored};
use crate::epoll;
use crate::files::{Dropped, fd_limit, is_leaving, is_watched};
use crate::notices;
use crate::pipes::close_end;
use crate::process_files::{self, tell_of_life};
use crate::signals::{
    comes_first, leave_groups, release, rows_in_use, send, stands_still, status_of, threads_of,
    wake_threads,
};
use crate::sockets;
use crate::waits::wait_alone;
use crate::watches::drop_all_of;
use abi::layout::{
    ChildNews, Errno, FileKind, Futex, Job, Life, MemoryState, Over, ProcessState, WaitFor,
    wait_event,
};
use abi::{Answer, Numbered, Refusal, Reply, Stop};
use ground::Cut;
use ground::ids::{BlockId, Fd, FileId, Slot, TerminalId};
use ground::lock::{self, Locked, Outside, Quiet};
use ground::tables::area::Loaded;
use ground::tables::files::{BlockOwner, Descriptor};
use ground::tables::global;
use ground::tables::processes::{Controls, Lives, Pid, Process, Reason, Signal, SignalSet, Status};
use ground::word::{OrZero, Word};

/// The program of a thread is over. With `THREAD_OVER` only the thread is, or else its whole process. `NotHere` when something
/// in it is for TypeScript, and then nothing has changed.
#[unsafe(no_mangle)]
pub extern "C" fn end(caller: u32, status: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        if !can_leave(locked.quiet(), me) {
            return Err(Refusal::NotHere);
        }
        leave(locked, me.slot, Status::from_number(status));
        Ok(())
    })
    .into()
}

// What may end with it. All of that is asked before the first change, because nothing may fail after it.

/// What this module does not do yet: another program that follows, a Worker that was told to stop and may still write, the end of
/// a terminal's session, a write to a terminal that was cut off, and open files of kinds that JavaScript looks after.
#[inline(always)]
fn can_leave(quiet: Quiet, me: Caller) -> bool {
    let is_plain = me.process.after().is(Job::None)
        && me.process.held_by().is(None)
        && me.thread.held_by().is(None);
    let leads = me.process.session().get() == me.process.pid().get()
        && !me.process.terminal().is(Controls::Nothing);
    if !is_plain || leads || global::locks().get() || is_watched() || is_anybody_writing() {
        return false;
    }
    can_drop(quiet, me.thread.uses().get())
        && can_drop(quiet, me.thread.uses_too().get())
        && can_close_all(quiet, me.process)
        && can_others_end(quiet, me)
}
/// A terminal goes on with others when its writer stops or leaves.
#[inline(always)]
fn is_anybody_writing() -> bool {
    TerminalId::first(TerminalId::MOST).any(|terminal| !terminal.row().writer().is(0))
}
fn can_close_all(quiet: Quiet, process: &Process) -> bool {
    let fds = 0..process.fd_high().get();
    can_drop(quiet, process.cwd().get())
        && can_drop(quiet, process.program().get())
        && fds
            .map(|fd| process.fds().at(fd).get())
            .all(|descriptor| can_drop(quiet, descriptor.map(Descriptor::file)))
}
/// The end of a process sends SIGHUP to stopped groups that nobody looks after any more, and the end of number 1 sends SIGKILL
/// to everybody. Most only hear of it. But one whose first thread has left, and whose others have not begun, ends right here.
#[inline(always)]
fn can_others_end(quiet: Quiet, me: Caller) -> bool {
    if global::stopped().is(0) && !global::first().is(Some(me.thread.home().get())) {
        return true;
    }
    for slot in rows_in_use(quiet) {
        let row = slot.row();
        let may_end_here = !row.state().is(ProcessState::Free) && row.first_left().get();
        if may_end_here && !can_close_all(quiet, row) {
            return false;
        }
    }
    true
}
/// Whether an open file can close here, whoever else has it. There is nothing against closing none.
#[inline(always)]
pub fn can_drop(_: Quiet, file: Option<FileId>) -> bool {
    let Some(file) = file else {
        return true;
    };
    let row = file.row();
    match Behind::of(row.kind().get()) {
        Behind::Pipe(_)
        | Behind::Terminal
        | Behind::Socket
        | Behind::Event
        | Behind::Timer
        | Behind::Signals
        | Behind::Watching
        | Behind::Process
        | Behind::Epoll => return true,
        Behind::Store => {}
        Behind::Elsewhere => return false,
    }
    let Some(handle) = row.handle().get() else {
        return false;
    };
    let inode = handle.row().inode().get();
    inode.is_some_and(|inode| !inode.is_computed() && !is_leaving(inode.row()))
        && handle.row().flock().is(0)
}
/// One less has an open file. The last one closes it. `can_drop` has said that this is possible here.
#[inline(never)]
pub fn drop_file(me: Locked, file: FileId) {
    let row = file.row();
    let behind = Behind::of(row.kind().get());
    if let Behind::Store = behind {
        return drop_stored(me, file);
    }
    me.add(row.refs(), -1);
    if !row.refs().is(0) {
        return;
    }
    // This may take several savepoints. A file that nobody has and that is not free yet is closed by whoever repairs the tables.
    if !row.watches().is(0) {
        drop_all_of(me, file);
    }
    match behind {
        Behind::Event => me.set(row.event().get().row().is_used(), false),
        Behind::Timer => me.set(row.timer().get().row().is_used(), false),
        Behind::Signals => me.set(row.signals().get().row().is_used(), false),
        Behind::Epoll => epoll::close(me, row.epoll().get()),
        Behind::Watching => notices::close(me, row.inotify().get()),
        Behind::Process => process_files::close(me, row.process().get()),
        Behind::Pipe(_) | Behind::Terminal | Behind::Socket => {}
        // The first has gone above, and `can_drop` lets no other come here.
        Behind::Store | Behind::Elsewhere => ground::trap(),
    }
    me.set(row.kind(), FileKind::Free);
    me.fill(global::file_hint(), file);
    match behind {
        Behind::Pipe(end) => close_end(me, row.pipe().get(), end),
        Behind::Socket => sockets::close(me, row.socket().get()),
        _ => {}
    }
}
/// A descriptor that may be the last one of something that others wait for. `close` of `files.rs` has every other case, and has
/// left files of the store alone for reasons that hold here too.
#[inline(never)]
pub fn close_last(outside: &mut Outside, caller: u32, fd: i32) -> Result<(), Refusal> {
    let me = Caller::of(caller);
    let place = me.place(Fd::from_program(fd).ok_or(Errno::EBADF)?);
    lock::with(outside, me.worker, |locked| {
        let file = place.get().ok_or(Errno::EBADF)?.file();
        if !can_close_last(locked, file) {
            return Err(Refusal::NotHere);
        }
        locked.set(place, None);
        drop_file(locked, file);
        Ok(())
    })
}
/// The same for a copy that takes the place of such a descriptor. `dup` of `files.rs` has every other case.
#[inline(never)]
pub fn dup_onto_last(
    outside: &mut Outside,
    caller: u32,
    fd: i32,
    target: i32,
    closes_with_exec: bool,
) -> Answer {
    let me = Caller::of(caller);
    lock::with(outside, me.worker, |locked| {
        let file = me.descriptor(fd).ok_or(Refusal::NotHere)?.file();
        let target = Fd::from_program(target)
            .filter(|target| target.index() < fd_limit(me) && target.index() as i32 != fd)
            .ok_or(Refusal::NotHere)?;
        let place = me.place(target);
        let old = place.get().ok_or(Refusal::NotHere)?.file();
        if !can_close_last(locked, old) {
            return Err(Refusal::NotHere);
        }
        locked.set(place, None);
        drop_file(locked, old);
        // Not before the old one is closed. That may take several savepoints, and after a Worker that ends between two of them a
        // file with one holder too many would stay open for ever.
        locked.add(file.row().refs(), 1);
        locked.set(place, Some(Descriptor::new(file, closes_with_exec)));
        Ok(target)
    })
    .into()
}
#[inline(always)]
fn can_close_last(locked: Locked, file: FileId) -> bool {
    !is_stored(file.row().kind().get())
        && !global::locks().get()
        && can_drop(locked.quiet(), Some(file))
}
/// As `close` does it. The words written down before it stay so.
#[inline(always)]
fn drop_stored(me: Locked, file: FileId) {
    let Ok(dropped) = Dropped::of(me.quiet(), file) else {
        ground::trap();
    };
    dropped.go(&mut me.notes());
}

// Leaving

/// The process is over when its last thread has left, so nobody runs in its memory any more.
fn leave(me: Locked, slot: Slot, status: Status) {
    let row = slot.row();
    let home = row.home().get();
    let process = home.row();
    drop_from(me, row.uses());
    drop_from(me, row.uses_too());
    let is_over = slot == home && row.threads().is(0);
    if is_over {
        return finish(me, home, status);
    }
    if status != Status::THREAD_OVER {
        dismiss(me, home, status, Reason::Leaving);
    }
    stop_waiting(me, row);
    me.set(row.active(), false);
    if slot == home {
        leave_first(me, row, status);
    } else {
        drop_thread(me, slot);
    }
    // A `fork` may be waiting until this one runs no more.
    if process.still().get() {
        wake_threads(me, home);
    }
    finish_when_left(me, home);
    // It may be the last one that ran of a program that was told to stop.
    stands_still(me, home);
}
/// Whoever takes the last thread away ends the process.
pub fn finish_when_left(me: Locked, home: Slot) {
    let row = home.row();
    if row.threads().is(0) && row.first_left().get() {
        finish(me, home, Status::NONE);
    }
}
/// Nobody runs the program of this process any more. If this Worker is ended before it is through, whoever buries it goes on from here.
fn finish(me: Locked, home: Slot, status: Status) {
    let row = home.row();
    let told = row.exit().get();
    me.set(row.worker(), Lives::In(me.worker()));
    // What follows closes files, and that can send the process a signal. It must not end once more in the middle of this.
    me.set(row.first_left(), false);
    end_process(me, home, told.unwrap_or(status));
}
/// The row stays, because it is also the one of the process.
fn leave_first(me: Locked, row: &Process, status: Status) {
    me.set(row.first_left(), true);
    me.set(row.worker(), Lives::Nowhere);
    if status == Status::THREAD_OVER {
        me.set(row.thread(), 0);
        me.set(row.blocked(), SignalSet::ALL);
    }
}
fn drop_thread(me: Locked, slot: Slot) {
    let row = slot.row();
    let home = row.home().get();
    let process = home.row();
    me.add(process.cpu_past(), row.cpu().get() as i32);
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
fn stop_waiting(me: Locked, row: &Process) {
    if row.futex().is(Futex::None) {
        return;
    }
    if row.futex().is(Futex::Waiting) {
        let waiters = row.home().get().row().waiters();
        me.add(waiters, -1);
        me.confirm(waiters);
    }
    me.set(row.futex(), Futex::None);
}
/// Tell all threads of a process to leave. The first reason counts. A signal still ends a process that was to run another
/// program, and one that is stopped takes the signals in their own order.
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
    let Some(before) = row.exit().get() else {
        return true;
    };
    let Reason::Signal(signal) = why else {
        return false;
    };
    if !row.after().is(Job::None) {
        return true;
    }
    let is_stopped = !row.stopped().is(None);
    is_stopped
        && before
            .signal()
            .is_some_and(|first| comes_first(row, first, signal))
}

// The end of a process

/// Each step leaves whole tables and is over with its savepoint, so that the list of what to undo stays short.
fn end_process(me: Locked, slot: Slot, status: Status) {
    let row = slot.row();
    unqueue(me, row);
    for fd in 0..row.fd_high().get() {
        let descriptor = row.fds().at(fd);
        if let Some(open) = descriptor.get() {
            me.set(descriptor, None);
            drop_file(me, open.file());
            me.savepoint();
        }
    }
    drop_from(me, row.cwd());
    me.savepoint();
    drop_from(me, row.program());
    me.savepoint();
    me.set(row.job(), Job::None);
    free_memory(me, row);
    // Blocks for a job, or reserved for one that was never handed over.
    free_blocks(me, slot);
    me.savepoint();
    me.set(row.status(), status);
    leave_groups(me, slot);
    release(me, row);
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
        end_system(me, status);
    }
}
/// One that has ended and waits for its parent to ask belongs to no app any more. The last one makes room for another app, and
/// whoever has started it hears that.
fn leave_app(me: Locked, row: &Process) {
    let Some(app) = row.app().get() else {
        return;
    };
    let app = app.row();
    me.set(row.app(), None);
    me.add(app.left(), -1);
    if app.left().is(0) {
        me.set(app.first(), Pid(0));
        me.wake(app.owner().get());
    }
}
/// Lets go of the open file that a word names, if it names one.
fn drop_from(me: Locked, word: &Word<OrZero<FileId>>) {
    if let Some(file) = word.get() {
        me.set(word, None);
        drop_file(me, file);
    }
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
/// Process number 1 has ended, and everybody else ends with it.
fn end_system(me: Locked, status: Status) {
    me.set(global::over_status(), status);
    // From here on nothing new starts, and whoever is left can be ended by anybody.
    me.set(global::over(), Over::Init);
    me.wake_system();
    me.savepoint();
    for slot in rows_in_use(me.quiet()) {
        let row = slot.row();
        let is_there = !row.state().is(ProcessState::Free) && !row.state().is(ProcessState::Zombie);
        if is_there && row.home().is(slot) && !row.is_page().get() {
            send(me, slot, Signal::KILL);
            me.savepoint();
        }
    }
}

/// The process or thread in `row` is about to go, and waits for a Worker no more.
fn unqueue(me: Locked, row: &Process) {
    if row.state().is(ProcessState::Ready) {
        me.add(global::queued(), -1);
    }
}
fn free_memory(me: Locked, row: &Process) {
    if let Some(memory) = row.memory().get() {
        me.set(memory.row().state(), MemoryState::Free);
        me.set(row.memory(), None);
    }
}
fn free_blocks(me: Locked, slot: Slot) {
    let mut count = 0;
    for block in BlockId::first(BlockId::count()) {
        if block.owner().is(Some(BlockOwner::from(slot))) {
            me.set(block.owner(), None);
            count += 1;
        }
    }
    if count > 0 {
        me.add(global::blocks(), -count);
    }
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
    /// As the part beside the program puts it: two bits, and from bit 8 on the events.
    #[inline(always)]
    fn from_number(how: i32) -> Wait {
        const RETURNS: i32 = 1;
        const KEEPS: i32 = 2;
        const EVENTS_SHIFT: i32 = 8;
        Wait {
            events: how >> EVENTS_SHIFT,
            returns: how & RETURNS != 0,
            keeps: how & KEEPS != 0,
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
}
/// The two words of a [`Reply`] with the child's number, and then its status. Both are 0 when there is none yet.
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
    let (pid, status) = match result {
        Ok(Some(Child { pid, status })) => (pid.0, status.number()),
        Ok(None) | Err(_) => (0, 0),
    };
    let (answer, value) = Reply::from(result.map(|_| pid as u32)).words();
    let reply = me.area().reply();
    reply.at(0).put(answer.number());
    reply.at(1).put(value as i32);
    reply.at(2).put(status);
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
    let which = match which.ok_or(Refusal::NotHere)? {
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
            };
            if !wait.keeps {
                collect(locked, slot, me.process, is_over);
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
/// The parent has been told.
#[inline(always)]
fn collect(me: Locked, child: Slot, parent: &Process, is_over: bool) {
    let row = child.row();
    if !is_over {
        return me.set(row.news(), ChildNews::None);
    }
    let own = row.cpu_past().get().wrapping_add(row.cpu().get());
    me.add(
        parent.cpu_children(),
        own.wrapping_add(row.cpu_children().get()) as i32,
    );
    vacate(me, child);
}
