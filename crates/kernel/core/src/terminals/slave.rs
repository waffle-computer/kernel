//! `read` and `write` of the programs that run in a terminal.
use super::line::{finished_lines, has_input, is_line_mode, readable};
use super::notes::{go_on, show};
use super::screen::{can_write, has, print, shown_end};
use super::sessions::{WhenDeaf, in_foreground};
use crate::calls::Caller;
use crate::held::{Step, hold, keep};
use crate::reads::NO_FILE;
use crate::waits::{look_again_at, wait_alone, wait_if_it_may, wait_in, wait_no_more, wake_for};
use abi::layout::{Errno, Master, control_character as key, local_flag, moved, ring};
use abi::questions::Ready;
use abi::times::{Milliseconds, Moment};
use abi::{Refusal, Stop};
use ground::ids::{FileId, Slot, TerminalId};
use ground::lock::Locked;
use ground::tables::area::STAGE_BYTES;
use ground::tables::files::WaitList;
use ground::tables::processes::{Process, Signal};
use ground::tables::terminals::{AtTerminal, Needs, Settings, Terminal};
use ground::word::{OrZero, Word};

/// A writer who waits goes on when there is this much room, so that it isn't woken for each byte that somebody reads.
const WRITER_ROOM: u32 = ring::OUT / 2;
/// The unit of `TIME`.
const TENTH: f64 = 100.0;

// Reading

/// Whether a `read` of this file has to know what time it is. It takes a call of JavaScript to find out, and not under the lock.
#[inline(always)]
pub fn needs_clock(me: Caller, file: FileId, step: Step) -> bool {
    if let Some(needs) = begun(me, step) {
        return needs.tenths > 0 || !me.thread.reads_until().is(None);
    }
    let settings = file.row().terminal().get().row().settings();
    !is_line_mode(settings) && settings.key(key::TIME) > 0
}
/// What the call has begun with, if it has waited already. A process that was stopped meanwhile begins anew.
#[inline(always)]
fn begun(me: Caller, step: Step) -> Option<Needs> {
    match me.thread.at_terminal().get() {
        AtTerminal::Reads(needs) if step.goes_on() => Some(needs),
        _ => None,
    }
}
/// What there is to read, up to `bytes` of it, goes onto the stage. In line mode that is at most one line.
#[inline(always)]
pub fn read(
    locked: Locked,
    me: Caller,
    file: FileId,
    bytes: u32,
    step: Step,
    now: Option<Moment>,
) -> Result<u32, Stop> {
    // Somebody has changed the settings since the caller looked.
    if now.is_none() && needs_clock(me, file, step) {
        return Err(Refusal::Busy.into());
    }
    let terminal = file.row().terminal().get();
    let row = terminal.row();
    let begun = begun(me, step);
    let there = if is_free(row.reader(), me) {
        there(row)
    } else {
        0
    };
    if begun.is_none() {
        // What a call has got already it may keep.
        if step.is_later() && (there == 0 || !step.has_more()) || is_hung_up(row) {
            return Ok(0);
        }
        if !step.is_later() {
            may_begin(locked, me, file)?;
        }
    }
    if there == 0 {
        return wait_to_read(locked, me, file, begun, now);
    }
    let needs = begun.unwrap_or(needs_of(row.settings()));
    let is_line = is_line_mode(row.settings());
    let there = there - is_line as u32;
    let count = bytes.min(STAGE_BYTES).min(there);
    let is_over = count >= needs.least as u32
        || count == bytes
        || is_hung_up(row)
        || row.input_over().get()
        || step.is_later() && begun.is_none()
        || file.row().flags().get().is_nonblocking();
    if is_over {
        // Whoever waits hears of what is left from `go_on`.
        if row.reader().is(Some(me.slot)) {
            locked.set(row.reader(), None);
        }
        forget(locked, me.thread);
        keep(locked, me, file, step);
    } else {
        let left = Needs {
            least: needs.least - count as u8,
            tenths: needs.tenths,
        };
        let until = now
            .filter(|_| needs.tenths > 0)
            .map(|now| later(now, needs.tenths));
        remember(locked, me, row, left, until);
        me.area().rest().put(NO_FILE);
        hold(locked, me, file);
    }
    take(locked, me, row, count, is_line && count == there);
    go_on(locked, terminal);
    Ok(if is_over {
        count
    } else {
        count | moved::NEEDS_MORE
    })
}
/// Whether the first step of a `read` can be made now.
#[inline(always)]
fn may_begin(locked: Locked, me: Caller, file: FileId) -> Result<(), Stop> {
    // Woken all the same, it must not get before the others again.
    if is_stopped(me) {
        return Err(Stop::NotYet(wait_alone(me.slot)));
    }
    in_foreground(locked, me, file, Signal::TTIN, WhenDeaf::Fails)
}
/// There is nothing that the caller may take. It waits, or its `read` is over without a byte.
#[inline(always)]
fn wait_to_read(
    locked: Locked,
    me: Caller,
    file: FileId,
    begun: Option<Needs>,
    now: Option<Moment>,
) -> Result<u32, Stop> {
    let row = file.row().terminal().get().row();
    let settings = row.settings();
    if is_hung_up(row) {
        return Err(Errno::EIO.into());
    }
    if row.input_over().get() {
        return Ok(0);
    }
    let runs_from_start = !is_line_mode(settings) && settings.key(key::MIN) == 0;
    let until = if begun.is_some() {
        me.thread.reads_until().get()
    } else {
        now.filter(|_| runs_from_start)
            .map(|now| later(now, settings.key(key::TIME)))
    };
    let is_late = until.zip(now).is_some_and(|(until, now)| now >= until);
    if is_late || begun.is_none() && runs_from_start && until.is_none() {
        return Ok(0);
    }
    let seen = wait_if_it_may(locked, me, file, row.read_wait())?;
    remember(locked, me, row, begun.unwrap_or(needs_of(settings)), until);
    Err(look_again_at(me, seen, until))
}
#[inline(always)]
fn later(now: Moment, tenths: u8) -> Moment {
    now.after(Milliseconds(tenths as f64 * TENTH))
}
/// What a `read` that begins now keeps. Without a least count any byte ends it, and its time runs from the start.
#[inline(always)]
fn needs_of(settings: &Settings) -> Needs {
    if is_line_mode(settings) {
        return Needs {
            least: 0,
            tenths: 0,
        };
    }
    match settings.key(key::MIN) {
        0 => Needs {
            least: 1,
            tenths: 0,
        },
        least => Needs {
            least,
            tenths: settings.key(key::TIME),
        },
    }
}
/// How many bytes there are for the next step, and in line mode one more than the first line has, because that may be empty.
#[inline(always)]
fn there(row: &Terminal) -> u32 {
    let line = row.line();
    if !is_line_mode(row.settings()) {
        return readable(line);
    }
    if finished_lines(line) == 0 {
        return 0;
    }
    let end = row.line_ends().at(line.line_tail().get());
    end.wrapping_sub(line.read_tail().get()) + 1
}
/// Hands over the first `count` bytes of the input.
#[inline(always)]
fn take(locked: Locked, me: Caller, row: &Terminal, count: u32, ends_line: bool) {
    let line = row.line();
    let stage = me.area().stage();
    let (first, rest) = row.input().parts(line.read_tail().get(), count);
    stage.take(first);
    stage.part(first.len(), rest.len()).take(rest);
    if ends_line {
        locked.add(line.line_tail(), 1);
    }
    if count > 0 {
        locked.add(line.read_tail(), count as i32);
    }
    // Before anybody types into the room that this leaves.
    row.save(locked, shown_end(row));
}
/// Nobody has this turn, or the caller has it.
#[inline(always)]
fn is_free(turn: &Word<OrZero<Slot>>, me: Caller) -> bool {
    turn.is(None) || turn.is(Some(me.slot))
}
/// The `read` goes on later. It is the first in the line if nobody else is.
#[inline(always)]
fn remember(locked: Locked, me: Caller, row: &Terminal, needs: Needs, until: Option<Moment>) {
    let thread = me.thread;
    if row.reader().is(None) {
        locked.set(row.reader(), Some(me.slot));
    }
    let reads = AtTerminal::Reads(needs);
    if !thread.at_terminal().is(reads) {
        locked.set(thread.at_terminal(), reads);
    }
    if !thread.reads_until().is(until) {
        locked.set(thread.reads_until(), until);
    }
}
#[inline(always)]
fn forget(locked: Locked, thread: &Process) {
    if !thread.at_terminal().is(AtTerminal::Nothing) {
        locked.set(thread.at_terminal(), AtTerminal::Nothing);
    }
    if !thread.reads_until().is(None) {
        locked.set(thread.reads_until(), None);
    }
}

// Writing

/// Prints what is on the stage, or as much as there is room for. `bytes` is all that the call still has. From the first step of a
/// `write` to its last one nobody else can print.
#[inline(always)]
pub fn write(locked: Locked, me: Caller, file: FileId, bytes: u32) -> Result<u32, Stop> {
    let terminal = file.row().terminal().get();
    let row = terminal.row();
    if row.master().is(Master::Nobody) {
        return Err(Errno::EIO.into());
    }
    // Another one may have its turn meanwhile, so this one must not begin again before it goes on.
    if is_stopped(me) {
        return Err(Stop::NotYet(wait_alone(me.slot)));
    }
    if has(row.settings().local().get(), local_flag::TOSTOP) {
        in_foreground(locked, me, file, Signal::TTOU, WhenDeaf::GoesOn)?;
    }
    if bytes == 0 {
        return Ok(0);
    }
    let has_begun = me.thread.at_terminal().is(AtTerminal::Writes);
    let is_mine = row.writer().is(Some(me.slot));
    if !is_free(row.writer(), me) {
        return Err(wait_for_turn(locked, me, file, has_begun)?);
    }
    let from = me.area().stage().part(0, bytes.min(STAGE_BYTES));
    let mut count = print(locked, row, from);
    let waits = !file.row().flags().get().is_nonblocking();
    if count == 0 && waits {
        // Twice as much saves every other wake-up of a long write. But whoever reads may take only what one short write has, and then
        // wait for that.
        want(locked, row, WRITER_ROOM.min(from.len() * 2).min(bytes));
        // The page makes room without the lock. It may have done so before it could see that somebody waits.
        count = print(locked, row, from);
    }
    if count == bytes {
        pass_on(locked, row);
        forget(locked, me.thread);
    } else if !is_mine && (count > 0 || waits) {
        let_nobody_print(locked, me, row);
    }
    if count > 0 {
        if count < bytes {
            hold(locked, me, file);
            wait_no_more(locked, me.slot, row.room_wait());
        }
        show(locked, terminal);
        return Ok(count);
    }
    let seen = wait_if_it_may(locked, me, file, row.room_wait())?;
    Err(Stop::NotYet(seen))
}
/// Somebody else writes. As on Linux, only a `write` that comes new looks at the flag here, and none that waits for its turn already.
#[inline(always)]
fn wait_for_turn(locked: Locked, me: Caller, file: FileId, has_begun: bool) -> Result<Stop, Errno> {
    let list = file.row().terminal().get().row().room_wait();
    if has_begun {
        return Ok(Stop::NotYet(wait_in(locked, me, file, list)));
    }
    let seen = wait_if_it_may(locked, me, file, list)?;
    locked.set(me.thread.at_terminal(), AtTerminal::Writes);
    Ok(Stop::NotYet(seen))
}
/// A signal has stopped the caller's process, and nothing makes the caller leave.
#[inline(always)]
fn is_stopped(me: Caller) -> bool {
    use ground::tables::processes::Reason;
    let leaves = matches!(
        me.thread.kill().get(),
        Some(Reason::Leaving | Reason::Signal(Signal::KILL))
    );
    !leaves && !me.process.stopped().is(None)
}
/// Says that somebody waits until there is so much room.
#[inline(always)]
fn want(locked: Locked, row: &Terminal, least: u32) {
    let wanted = row.wanted();
    let before = wanted.get();
    if before == 0 || least < before {
        locked.set(wanted, least);
    }
    locked.confirm(wanted);
}
/// Others may print.
#[inline(always)]
fn pass_on(locked: Locked, row: &Terminal) {
    if !row.writer().is(None) {
        locked.set(row.writer(), None);
        wake_for(locked, row.room_wait(), Ready::WRITE);
    }
}

// For whoever asks whether it is ready

/// There is something to read, or never will be.
#[inline(always)]
pub fn can_read(row: &Terminal) -> bool {
    has_input(row) || row.input_over().get()
}
/// Nobody types or looks any more.
#[inline(always)]
pub fn is_hung_up(row: &Terminal) -> bool {
    row.master().is(Master::Nobody)
}
/// As on Linux, nobody can print while somebody else does, whatever room there is.
#[inline(always)]
pub fn can_print(row: &Terminal) -> bool {
    can_write(row) && row.writer().is(None)
}
/// The list of those who want to print. It is woken when they can. Whoever knows that already waits for a change.
#[inline(always)]
pub fn wait_to_print(locked: Locked, terminal: TerminalId, is_known: bool) -> &'static WaitList {
    const LEAST: u32 = 2;
    let row = terminal.row();
    want(locked, row, LEAST);
    // The page may have made room before it could see that. Then the note wakes whoever waits, once the lock is free. While
    // somebody else prints, the end of that does it, and room alone doesn't help.
    if !is_known && can_print(row) {
        terminal.note(locked);
    }
    row.room_wait()
}

/// Until the caller's call is over, nobody else prints.
#[inline(always)]
pub fn let_nobody_print(locked: Locked, me: Caller, row: &Terminal) {
    locked.set(row.writer(), Some(me.slot));
    locked.set(me.thread.at_terminal(), AtTerminal::Writes);
}

// The end of a call

/// The call of this thread is over: it has its answer, a handler runs in the middle of it, its process is stopped, or the thread
/// has left. On Linux too, a `read` that is made again after that begins anew, and others may print meanwhile.
#[inline(always)]
pub fn end_call(locked: Locked, thread: Slot) {
    if !thread.row().at_terminal().is(AtTerminal::Nothing) {
        leave_terminal(locked, thread);
    }
}
#[inline(never)]
fn leave_terminal(locked: Locked, thread: Slot) {
    forget(locked, thread.row());
    for terminal in TerminalId::first(TerminalId::MOST).map(TerminalId::row) {
        if terminal.writer().is(Some(thread)) {
            pass_on(locked, terminal);
        }
        if terminal.reader().is(Some(thread)) {
            // There may be something to read that the others had to leave.
            locked.set(terminal.reader(), None);
            wake_for(locked, terminal.read_wait(), Ready::READ);
        }
    }
}
