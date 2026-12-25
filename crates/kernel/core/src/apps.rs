//! Commands and apps that the page starts. Each is a tree: its first process, and all that this one and its children start,
//! whatever group or session they go to and whoever of them ends first. Its number is that of its first process, which nobody else
//! gets as long as one of them is left.
//!
//! As with `cgroup.kill` of Linux, a signal finds all of them under one lock, and one that is being killed has no more children.
use crate::calls::{Caller, begin};
use crate::ends::can_signal;
use crate::groups::processes;
use crate::jobs::{Request, place, set_job};
use crate::kill::Sent;
use crate::processes::{be_born, begin_leader, free_slot, is_at_limit, refer};
use crate::signals::send;
use crate::terminals;
use abi::layout::{Errno, Job, kernel};
use abi::times::Moment;
use abi::{Answer, Refusal, Small};
use ground::Cut;
use ground::free::Fresh;
use ground::ids::{AppId, BlockId, Slot};
use ground::lock::{self, Locked, Quiet};
use ground::tables::files::Descriptor;
use ground::tables::global;
use ground::tables::processes::{Gid, Pid, Process, Uid};

/// Where programs find the root directory, behind the usual three descriptors. The page has it there too.
const ROOT_FD: u32 = 3;

/// The page's process starts a program: all that it finds when it begins, in one step. Answers the number of the process, which is
/// that of its app too. Why the program itself could not begin is in its status.
///
/// What it runs is in blocks that the caller has reserved, and they are the caller's still when this fails. `input`, `output` and
/// `errors` are the caller's descriptors that the program gets as 0, 1 and 2, or -1 for one that is closed. A `terminal` belongs to
/// its session then, or -1 for none. Its connections to other computers leave by the `gateway`, and with 0 there are none. When it
/// `is_first`, it is process number 1 of its system.
#[unsafe(no_mangle)]
pub extern "C" fn start_for(
    caller: u32,
    now: Moment,
    block: u32,
    bytes: u32,
    uid: i32,
    gid: i32,
    terminal: i32,
    gateway: i32,
    input: i32,
    output: i32,
    errors: i32,
    is_first: i32,
) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        if is_first != 0 {
            take_first_number(locked)?;
        }
        let standard = [given(me, input)?, given(me, output)?, given(me, errors)?];
        let quiet = locked.quiet();
        let app = AppId::first(AppId::MOST).find(|app| app.row().first().is(NOBODY));
        let app = app.ok_or(Errno::EAGAIN)?;
        let new = free_slot(quiet, true).ok_or(Errno::EAGAIN)?;
        if is_at_limit(quiet) {
            return Err(Errno::EAGAIN.into());
        }
        let terminal = match terminal {
            kernel::NONE => None,
            number => Some(terminals::for_new_session(quiet, number)?),
        };
        // It leads a session of its own, so it gets no signals that are meant for others, and nobody has to continue it.
        let slot = begin_leader(locked, new, Some(me.slot));
        locked.fill(new.field(Process::uid), Uid(uid));
        locked.fill(new.field(Process::gid), Gid(gid));
        locked.fill(new.field(Process::gateway), gateway);
        let directory = me.process.cwd().get();
        locked.fill(new.field(Process::cwd), directory);
        refer(locked, directory);
        for (fd, descriptor) in (0..).zip(standard) {
            give(locked, new, fd, descriptor);
        }
        let root = me.process.fds().at(ROOT_FD).get();
        give(locked, new, ROOT_FD, root.filter(|root| root.is_of_host()));
        open(locked, app, me.slot, slot);
        if let Some(terminal) = terminal {
            terminals::control(locked, slot.row(), terminal);
        }
        if is_first != 0 {
            locked.set(global::first(), Some(slot));
        }
        be_born(None, slot, now.0);
        let job = Request {
            kind: Job::Begin,
            program: None,
            block: BlockId::at(block),
            bytes,
            value: 0,
            arena: 0,
            from: 0,
        };
        set_job(locked, slot, job, slot.row());
        place(locked, slot, now);
        Ok(slot.row().pid().get())
    })
    .into()
}
/// The next process gets number 1, which there is once in the life of a system. The page has a number already, so those after that
/// have to be looked for.
fn take_first_number(me: Locked) -> Result<(), Refusal> {
    if !global::first().is(None) {
        return Err(Errno::EEXIST.into());
    }
    me.set(global::next_pid(), Pid(kernel::INIT_PID));
    me.set(global::pids_again(), true);
    Ok(())
}
/// What the page calls so. The program finds it as an ordinary descriptor.
#[inline(always)]
fn given(me: Caller, fd: i32) -> Result<Option<Descriptor>, Errno> {
    if fd == kernel::NONE {
        return Ok(None);
    }
    let descriptor = me.descriptor(fd).ok_or(Errno::EBADF)?;
    Ok(Some(Descriptor::new(descriptor.file(), false)))
}
#[inline(always)]
fn give(me: Locked, to: Fresh<Slot>, fd: u32, descriptor: Option<Descriptor>) {
    let Some(descriptor) = descriptor else {
        return;
    };
    let word = Some(descriptor.kept_by_exec());
    me.fill(to.field(|row| row.fds().at(fd)), word);
    me.fill(to.field(Process::fd_high), fd + 1);
    refer(me, Some(descriptor.file()));
}
fn open(me: Locked, app: AppId, owner: Slot, first: Slot) {
    let row = app.row();
    me.set(row.first(), first.row().pid().get());
    me.set(row.owner(), owner);
    me.set(row.left(), 1);
    me.set(row.begins(), true);
    me.set(first.row().app(), Some(app));
}
/// In a free row, for its first process.
const NOBODY: Pid = Pid(0);
/// Nothing when all of it have ended.
fn find(_: Quiet, app: i32) -> Option<AppId> {
    if app <= 0 {
        return None;
    }
    AppId::first(AppId::MOST).find(|row| row.row().first().is(Pid(app)))
}

/// Sends a signal to all processes of an app. With number 0 it only looks whether there are any.
#[unsafe(no_mangle)]
pub extern "C" fn end_app(caller: u32, app: i32, signal: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let what = Sent::from_program(signal)?;
        let app = find(locked.quiet(), app).ok_or(Errno::ESRCH)?;
        let Sent::Signal(signal) = what else {
            return Ok(());
        };
        let members = || processes(locked.quiet()).filter(|slot| slot.row().app().is(Some(app)));
        if !can_signal(locked.quiet(), members()) {
            return Err(Refusal::NotHere);
        }
        for slot in members() {
            send(locked, slot, signal);
            locked.savepoint();
        }
        Ok(())
    })
    .into()
}
/// So many processes.
struct Count(u32);
impl Small for Count {
    #[inline(always)]
    fn small(self) -> u32 {
        self.0
    }
}
/// How many processes of an app have not ended. Who started it is woken when the last one does.
#[unsafe(no_mangle)]
pub extern "C" fn app_count(caller: u32, app: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let app = find(locked.quiet(), app);
        let left = app.map_or(0, |app| app.row().left().get());
        Ok::<_, Refusal>(Count(left))
    })
    .into()
}
/// The first program of the caller's app runs from now on. Only the Worker that starts it says this, and nobody else is in the app
/// then.
#[unsafe(no_mangle)]
pub extern "C" fn has_begun(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        if let Some(app) = me.process.app().get() {
            locked.set(app.row().begins(), false);
        }
        Ok::<_, Refusal>(())
    })
    .into()
}
/// One that has ended and waits for its parent to ask belongs to no app any more. The last one makes room for another app, and
/// whoever has started it hears that.
pub fn leave_app(me: Locked, row: &Process) {
    let Some(app) = row.app().get() else {
        return;
    };
    let app = app.row();
    me.set(row.app(), None);
    me.add(app.left(), -1);
    if app.left().is(0) {
        me.set(app.first(), NOBODY);
        me.wake(app.owner().get());
    }
}
