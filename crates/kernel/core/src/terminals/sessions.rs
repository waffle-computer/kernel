//! Whose terminal it is. A session has one or none, and one group of the session is in its foreground: only that may read, and
//! hears of the keys that send signals.
use super::line;
use super::notes::noting_ends;
use super::open::free_if_unused;
use crate::calls::Caller;
use crate::groups::{Group, is_orphaned, signal_group};
use crate::held::hold;
use crate::signals::{rows_in_use, send};
use crate::waits::{wait_alone, wake_for, wake_waiters};
use abi::Stop;
use abi::layout::{Errno, Master, ProcessState};
use abi::questions::Ready;
use ground::ids::{FileId, Slot, TerminalId};
use ground::lock::{Locked, Quiet};
use ground::packed::Packed;
use ground::tables::processes::{Controls, Pid, Process, Signal, Uid};
use ground::tables::terminals::Terminal;

pub const NOBODY: Pid = Pid(0);

/// Whether a process leads its session.
#[inline(always)]
pub fn leads(process: &Process) -> bool {
    process.session().get() == process.pid().get()
}
/// The terminal of its session.
#[inline(always)]
pub fn own(process: &Process) -> Option<TerminalId> {
    match process.terminal().get() {
        Controls::Has(terminal) => Some(terminal),
        Controls::Nothing | Controls::Lost(_) => None,
    }
}
/// The terminal with this number, for a session that begins. It has to be there, and to be nobody's.
#[inline(always)]
pub fn for_new_session(_: Quiet, number: i32) -> Result<TerminalId, Errno> {
    let terminal =
        TerminalId::from_number(number).filter(|terminal| terminal.row().is_used().get());
    let terminal = terminal.ok_or(Errno::ENOTTY)?;
    if !terminal.row().session().is(NOBODY) {
        return Err(Errno::EPERM);
    }
    Ok(terminal)
}
/// Makes it the terminal of the session that `leader` leads.
#[inline(always)]
pub fn control(locked: Locked, leader: &Process, terminal: TerminalId) {
    let row = terminal.row();
    locked.set(row.session(), leader.session().get());
    locked.set(row.foreground(), leader.group().get());
    locked.set(leader.terminal(), Controls::Has(terminal));
}
/// The session has no terminal any more.
#[inline(never)]
pub fn release(locked: Locked, terminal: TerminalId) {
    let row = terminal.row();
    let had_session = !row.session().is(NOBODY);
    locked.set(row.session(), NOBODY);
    locked.set(row.foreground(), NOBODY);
    if !had_session {
        return;
    }
    for slot in rows_in_use(locked.quiet()) {
        let process = slot.row();
        let is_free = process.state().is(ProcessState::Free);
        if !is_free && process.terminal().is(Controls::Has(terminal)) {
            locked.set(process.terminal(), Controls::Nothing);
        }
    }
}

/// The leader of a session is about to end. Its terminal is free for another session, and the group in the foreground hears of it.
pub fn leader_ends(locked: Locked, leader: Slot) {
    let process = leader.row();
    if !leads(process) {
        return;
    }
    let terminal = match process.terminal().get() {
        Controls::Nothing => return,
        Controls::Lost(group) => {
            signal_group(locked, group, Signal::HUP, None);
            return signal_group(locked, group, Signal::CONT, None);
        }
        Controls::Has(terminal) => terminal,
    };
    let row = terminal.row();
    if !row.is_used().get() || row.session().get() != process.session().get() {
        return;
    }
    let group = row.foreground().get();
    release(locked, terminal);
    if group != NOBODY {
        signal_group(locked, group, Signal::HUP, None);
    }
}
/// Whoever types has gone.
///
/// It may be the end of a process that closes the last master, and the signals here may be for that very process. So whoever ends a
/// process has made sure before that nothing which is sent to it ends it once more.
#[inline(never)]
pub fn hang_up(locked: Locked, terminal: TerminalId) {
    let row = terminal.row();
    line::close(locked, row);
    locked.set(row.master(), Master::Nobody);
    let leader = process_called(locked.quiet(), row.session().get());
    let group = row.foreground().get();
    release(locked, terminal);
    wake_waiters(locked, row.read_wait());
    wake_waiters(locked, row.room_wait());
    free_if_unused(locked, terminal);
    let Some(leader) = leader else {
        return;
    };
    // The group in the foreground hears of it when the leader ends. Until then the leader's row keeps it.
    locked.set(leader.row().terminal(), Controls::Lost(group));
    // These come last. The leader may end right here, and take its last side of this terminal with it.
    send(locked, leader, Signal::HUP);
    send(locked, leader, Signal::CONT);
}
#[inline(always)]
fn process_called(quiet: Quiet, pid: Pid) -> Option<Slot> {
    rows_in_use(quiet).find(|slot| {
        let row = slot.row();
        row.pid().is(pid) && row.home().is(*slot) && !row.state().is(ProcessState::Free)
    })
}

/// What becomes of a call from the background when its program does not hear the signal for that.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum WhenDeaf {
    GoesOn,
    Fails,
}
/// Whether a call may go on that only the group in the foreground should make. If not, all of the caller's group get `signal`, and
/// the call is made again when the program goes on. `file` is what the call is on.
#[inline(always)]
pub fn in_foreground(
    locked: Locked,
    me: Caller,
    file: FileId,
    signal: Signal,
    when_deaf: WhenDeaf,
) -> Result<(), Stop> {
    let terminal = file.row().terminal().get();
    let foreground = terminal.row().foreground().get();
    let is_in_background = me.process.terminal().is(Controls::Has(terminal))
        && foreground != NOBODY
        && !me.process.group().is(foreground);
    if !is_in_background {
        return Ok(());
    }
    if me.process.ignored().get().has(signal) || me.thread.blocked().get().has(signal) {
        return match when_deaf {
            WhenDeaf::GoesOn => Ok(()),
            WhenDeaf::Fails => Err(Errno::EIO.into()),
        };
    }
    hold(locked, me, file);
    stop_group(locked, me.slot, signal).unpack()
}
#[inline(never)]
fn stop_group(locked: Locked, slot: Slot, signal: Signal) -> Packed<Result<(), Stop>> {
    let group = Group::of(slot.row().home().get().row());
    if is_orphaned(locked.quiet(), group, None) {
        return Packed::new(Err(Errno::EIO.into()));
    }
    // Before the signal, which moves the wake word.
    let seen = wait_alone(slot);
    signal_group(locked, group.group, signal, None);
    // Another thread may take the signal, and even handle it before this one sleeps. Then nobody else tells this one to look again.
    locked.wake(slot);
    Packed::new(Err(Stop::NotYet(seen)))
}

/// A size. Each word has two halves, as in the `winsize` of the C library.
#[derive(Clone, Copy)]
pub struct Size {
    /// The rows, and from bit 16 on the columns.
    pub letters: u32,
    /// The width in points of the screen, and from bit 16 on the height.
    pub points: u32,
}
impl Size {
    #[inline(always)]
    pub fn of(row: &Terminal) -> Size {
        let halves = |low: u32, high: u32| low & 0xffff | high << 16;
        Size {
            letters: halves(row.rows().get(), row.columns().get()),
            points: halves(row.width().get(), row.height().get()),
        }
    }
}
/// Programs in the foreground hear of a new size.
pub fn resize(locked: Locked, terminal: TerminalId, size: Size) {
    let row = terminal.row();
    let Size { letters, points } = size;
    let before = Size::of(row);
    if before.letters == letters && before.points == points {
        return;
    }
    locked.set(row.rows(), letters & 0xffff);
    locked.set(row.columns(), letters >> 16);
    locked.set(row.width(), points & 0xffff);
    locked.set(row.height(), points >> 16);
    let group = row.foreground().get();
    if group != NOBODY {
        signal_group(locked, group, Signal::WINCH, None);
    }
}
/// Whether the caller may choose the foreground. When nobody looks after its group, Linux has another error here than for all other
/// requests.
#[inline(always)]
pub fn may_set_foreground(locked: Locked, me: Caller, file: FileId) -> Result<(), Stop> {
    let may = in_foreground(locked, me, file, Signal::TTOU, WhenDeaf::GoesOn);
    if may == Err(Errno::EIO.into()) {
        return Err(Errno::ENOTTY.into());
    }
    may
}
/// Puts another group into the foreground of the terminal that `process` has.
#[inline(always)]
pub fn set_foreground(
    locked: Locked,
    process: &Process,
    row: &Terminal,
    group: Pid,
) -> Result<(), Errno> {
    if group.0 < 0 {
        return Err(Errno::EINVAL);
    }
    let session = session_of(locked.quiet(), group).ok_or(Errno::ESRCH)?;
    if !process.session().is(session) {
        return Err(Errno::EPERM);
    }
    locked.set(row.foreground(), group);
    // Somebody may have waited for a line that is theirs only now, or no longer.
    wake_for(locked, row.read_wait(), Ready::READ);
    Ok(())
}
/// The session of a group. As on Linux, a process that leads none may stand for one.
#[inline(always)]
fn session_of(quiet: Quiet, group: Pid) -> Option<Pid> {
    // Not a `find`, whose large closure would need a stack in memory.
    for slot in rows_in_use(quiet) {
        let row = slot.row();
        let is_process = row.home().is(slot) && !row.state().is(ProcessState::Free);
        if is_process && (row.group().is(group) || row.pid().is(group)) {
            return Some(row.session().get());
        }
    }
    None
}
/// `TIOCSCTTY`, on an open file that can read what is typed or not.
#[inline(always)]
pub fn take(
    locked: Locked,
    process: &Process,
    terminal: TerminalId,
    may_read: bool,
) -> Result<(), Errno> {
    if !leads(process) {
        return Err(Errno::EPERM);
    }
    match own(process) {
        Some(own) if own == terminal => return Ok(()),
        Some(_) => return Err(Errno::EPERM),
        None => {}
    }
    if !terminal.row().session().is(NOBODY) {
        return Err(Errno::EPERM);
    }
    // As on Linux: whoever may only write to a terminal can't get the rest of it this way.
    if !may_read && !process.uid().is(Uid::ROOT) {
        return Err(Errno::EPERM);
    }
    control(locked, process, terminal);
    Ok(())
}
/// `TIOCNOTTY`. When the leader gives its terminal away, the whole session loses it. Inside `set_terminal` the compiler would need
/// a stack in memory for this, and the module has none.
#[inline(never)]
pub fn give_up(locked: Locked, process: &Process, terminal: TerminalId) {
    if !leads(process) {
        return locked.set(process.terminal(), Controls::Nothing);
    }
    let group = terminal.row().foreground().get();
    release(locked, terminal);
    if group != NOBODY {
        noting_ends(locked, terminal, || {
            signal_group(locked, group, Signal::HUP, None);
            signal_group(locked, group, Signal::CONT, None);
        });
    }
}
