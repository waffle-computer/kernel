//! Which processes there are, and the groups and sessions that they belong to. A process that ends may have looked after groups,
//! and those that are stopped hear of it here.
use crate::calls::{Caller, begin};
use crate::signals::{rows_in_use, send};
use abi::layout::{Errno, ProcessState, kernel};
use abi::{Answer, Refusal};
use ground::ids::Slot;
use ground::lock::{self, Locked, Outside, Quiet};
use ground::tables::global;
use ground::tables::processes::{Controls, Pid, Process, Signal};
use ground::word::Word;

/// How a program calls its own process, or its own group.
pub const OWN: Pid = Pid(0);

/// The rows of all processes, without those of their other threads. One that has ended counts until its parent has asked.
#[inline(always)]
pub fn processes(quiet: Quiet) -> impl Iterator<Item = Slot> {
    rows_in_use(quiet).filter(|&slot| {
        let row = slot.row();
        !row.state().is(ProcessState::Free) && row.home().is(slot)
    })
}
/// The process that the caller names.
pub fn find(me: Locked, home: Slot, pid: Pid) -> Option<Slot> {
    if pid == OWN || home.row().pid().is(pid) {
        return Some(home);
    }
    processes(me.quiet()).find(|slot| slot.row().pid().is(pid))
}

#[unsafe(no_mangle)]
pub extern "C" fn getpid(caller: u32) -> Answer {
    Ok(Caller::of(caller).process.pid().get()).into()
}
/// Without a process number 1, a program whose parent has ended is told that it has one.
#[unsafe(no_mangle)]
pub extern "C" fn getppid(caller: u32) -> Answer {
    const NOBODY: Pid = Pid(0);
    const INIT: Pid = Pid(kernel::INIT_PID);
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |_| {
        if global::first().is(Some(me.thread.home().get())) {
            return Ok(NOBODY);
        }
        let parent = me.process.parent().get();
        Ok(parent.map_or(INIT, |parent| parent.row().pid().get()))
    })
    .into()
}
#[unsafe(no_mangle)]
pub extern "C" fn getpgid(caller: u32, pid: i32) -> Answer {
    number_of(caller, Pid(pid), Process::group)
}
#[unsafe(no_mangle)]
pub extern "C" fn getsid(caller: u32, pid: i32) -> Answer {
    number_of(caller, Pid(pid), Process::session)
}
#[inline(always)]
fn number_of(caller: u32, pid: Pid, field: impl FnOnce(&Process) -> &Word<Pid>) -> Answer {
    let (me, mut outside) = begin(caller);
    if pid == OWN {
        return Ok(field(me.process).get()).into();
    }
    lock::with(&mut outside, me.worker, |locked| {
        let home = find(locked, me.thread.home().get(), pid).ok_or(Errno::ESRCH)?;
        Ok(field(home.row()).get())
    })
    .into()
}
/// The caller begins a session of its own, without a terminal, and a group in it.
#[unsafe(no_mangle)]
pub extern "C" fn setsid(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let row = me.process;
        let pid = row.pid().get();
        if processes(locked.quiet()).any(|slot| slot.row().group().is(pid)) {
            return Err(Errno::EPERM.into());
        }
        locked.set(row.session(), pid);
        locked.set(row.group(), pid);
        locked.set(row.terminal(), Controls::Nothing);
        Ok(pid)
    })
    .into()
}
/// A process may move itself or a child, but the child only until that runs a program of its own.
#[unsafe(no_mangle)]
pub extern "C" fn setpgid(caller: u32, pid: i32, group: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    move_to(&mut outside, me, Pid(pid), Pid(group)).into()
}
#[inline(always)]
fn move_to(outside: &mut Outside, me: Caller, pid: Pid, group: Pid) -> Result<(), Refusal> {
    if group.0 < 0 {
        return Err(Errno::EINVAL.into());
    }
    lock::with(outside, me.worker, |locked| {
        let own = me.thread.home().get();
        let slot = find(locked, own, pid).ok_or(Errno::ESRCH)?;
        let row = slot.row();
        let session = me.process.session().get();
        if slot != own {
            may_move(row, own, session)?;
        }
        let pid = row.pid().get();
        let group = if group == OWN { pid } else { group };
        let to = Group { group, session };
        let is_there = || processes(locked.quiet()).any(|slot| Group::of(slot.row()) == to);
        if row.session().is(pid) || group != pid && !is_there() {
            return Err(Errno::EPERM.into());
        }
        locked.set(row.group(), group);
        Ok(())
    })
}
#[inline(always)]
fn may_move(child: &Process, parent: Slot, session: Pid) -> Result<(), Errno> {
    if !child.parent().is(Some(parent)) {
        return Err(Errno::ESRCH);
    }
    if !child.session().is(session) {
        return Err(Errno::EPERM);
    }
    if child.executed().get() {
        return Err(Errno::EACCES);
    }
    Ok(())
}

// Who looks after a group

/// A group of processes, and the session that it belongs to.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Group {
    pub group: Pid,
    session: Pid,
}
impl Group {
    #[inline(always)]
    pub fn of(row: &Process) -> Group {
        Group {
            group: row.group().get(),
            session: row.session().get(),
        }
    }
    /// Another group of the same session.
    #[inline(always)]
    fn is_beside(self, other: Group) -> bool {
        self.session == other.session && self.group != other.group
    }
}
fn is_alive(row: &Process) -> bool {
    matches!(
        row.state().get(),
        Some(ProcessState::Running | ProcessState::Ready)
    )
}
/// Whether no member's parent is in the same session but another group: then no shell there looks after the group. `without`
/// is a process that is about to end.
pub fn is_orphaned(quiet: Quiet, group: Group, without: Option<Slot>) -> bool {
    !rows_in_use(quiet).any(|slot| is_looked_after(slot, group, without))
}
fn is_looked_after(slot: Slot, group: Group, without: Option<Slot>) -> bool {
    let row = slot.row();
    if Some(slot) == without || !is_alive(row) || !row.group().is(group.group) {
        return false;
    }
    let Some(parent) = row.parent().get() else {
        return false;
    };
    // As on Linux: process number 1 looks after nobody's jobs.
    let is_there =
        Some(parent) != without && is_alive(parent.row()) && !global::first().is(Some(parent));
    is_there && Group::of(parent.row()).is_beside(group)
}
fn has_stopped(quiet: Quiet, group: Pid) -> bool {
    rows_in_use(quiet)
        .map(Slot::row)
        .any(|row| row.group().is(group) && !row.stopped().is(None))
}
/// `slot` ends. Groups that it looked after, or that it was the last link of, may hold stopped processes that nobody would
/// continue. A group that comes twice has nobody stopped the second time.
pub fn leave_groups(me: Locked, slot: Slot) {
    if global::stopped().is(0) {
        return;
    }
    let own = Group::of(slot.row());
    let parent = slot.row().parent().get();
    if parent.is_some_and(|parent| Group::of(parent.row()).is_beside(own)) {
        let_go(me, own, slot);
    }
    for child in rows_in_use(me.quiet()).map(Slot::row) {
        if is_alive(child) && child.parent().is(Some(slot)) && Group::of(child).is_beside(own) {
            let_go(me, Group::of(child), slot);
        }
    }
}
fn let_go(me: Locked, group: Group, without: Slot) {
    if !has_stopped(me.quiet(), group.group) || !is_orphaned(me.quiet(), group, Some(without)) {
        return;
    }
    signal_group(me, group.group, Signal::HUP, Some(without));
    signal_group(me, group.group, Signal::CONT, Some(without));
}
/// All processes of a group get a signal, but for one that is about to end.
pub fn signal_group(me: Locked, group: Pid, signal: Signal, without: Option<Slot>) {
    for slot in processes(me.quiet()) {
        if Some(slot) != without && slot.row().group().is(group) {
            send(me, slot, signal);
        }
    }
}
