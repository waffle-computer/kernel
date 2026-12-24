//! `read` and `write` of the programs that run in a terminal.
use super::line::{finished_lines, is_line_mode, readable};
use super::notes::{go_on, show};
use super::screen::{can_write, has, print, shown_end};
use super::sessions::{WhenDeaf, in_foreground};
use crate::calls::Caller;
use crate::held::{Step, hold, keep};
use crate::waits::{look_again_at, wait_alone, wait_if_it_may, wake_waiters};
use abi::layout::{Errno, Master, control_character as key, local_flag, ring};
use abi::times::{Milliseconds, Moment};
use abi::{Refusal, Stop};
use ground::ids::{FileId, Slot, TerminalId};
use ground::lock::Locked;
use ground::tables::area::STAGE_BYTES;
use ground::tables::files::WaitList;
use ground::tables::processes::{Process, Signal};
use ground::tables::terminals::{Arrivals, AtTerminal, Terminal};

/// A writer who waits goes on when there is this much room, so that it isn't woken for each byte that somebody reads.
const WRITER_ROOM: u32 = ring::OUT / 2;
/// The unit of `TIME`.
const TENTH: f64 = 100.0;

// Reading

/// Whether a `read` of this file has to know what time it is. It takes a call of JavaScript to find out, and not under the lock.
#[inline(always)]
pub fn needs_clock(me: Caller, file: FileId) -> bool {
    let settings = file.row().terminal().get().row().settings();
    !is_line_mode(settings) && settings.key(key::TIME) > 0 || !me.thread.reads_until().is(None)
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
    if now.is_none() && needs_clock(me, file) {
        return Err(Refusal::Busy.into());
    }
    let row = file.row().terminal().get().row();
    let reading = Reading {
        me,
        file,
        row,
        bytes: bytes.min(STAGE_BYTES),
        step,
    };
    if row.master().is(Master::Nobody) {
        return Ok(reading.last(locked)?);
    }
    // What a call has got already it may keep.
    if !step.is_later() {
        in_foreground(locked, me, file, Signal::TTIN, WhenDeaf::Fails)?;
    }
    if is_line_mode(row.settings()) {
        return reading.line(locked);
    }
    reading.raw(locked, now)
}
#[derive(Clone, Copy)]
struct Reading {
    me: Caller,
    file: FileId,
    row: &'static Terminal,
    bytes: u32,
    step: Step,
}
impl Reading {
    /// The arrivals of input that the call has seen so far, if it has waited for any.
    #[inline(always)]
    fn seen(self) -> Option<Arrivals> {
        match self.me.thread.at_terminal().get() {
            AtTerminal::Reads(seen) if self.step.goes_on() => Some(seen),
            _ => None,
        }
    }
    #[inline(always)]
    fn line(self, locked: Locked) -> Result<u32, Stop> {
        let row = self.row;
        if self.step.is_later() && self.is_at_start() {
            return Ok(0);
        }
        if finished_lines(row.line()) > 0 {
            let count = self.take_line(locked);
            go_on(locked, self.file.row().terminal().get());
            return Ok(count);
        }
        if self.step.is_later() {
            return Ok(0);
        }
        self.wait(locked, None)
    }
    /// Whether the last step has read all of its line. The next one is for the next call.
    #[inline(always)]
    fn is_at_start(self) -> bool {
        let line = self.row.line();
        let before = line.line_tail().get().wrapping_sub(1);
        self.row.line_ends().at(before) == line.read_tail().get()
    }
    #[inline(always)]
    fn raw(self, locked: Locked, now: Option<Moment>) -> Result<u32, Stop> {
        let (settings, there) = (self.row.settings(), readable(self.row.line()));
        let least = settings.key(key::MIN) as u32;
        let until = self
            .me
            .thread
            .reads_until()
            .get()
            .filter(|_| self.seen().is_some());
        let is_late = until.zip(now).is_some_and(|(until, now)| now >= until);
        let is_enough = self.step.is_later()
            || if there == 0 {
                least == 0 && (is_late || settings.key(key::TIME) == 0)
            } else {
                is_late || self.is_nonblocking() || there >= self.bytes.min(least)
            };
        if is_enough {
            let count = self.take(locked, there, false);
            go_on(locked, self.file.row().terminal().get());
            return Ok(count);
        }
        self.wait(locked, self.limit(now, until))
    }
    #[inline(always)]
    fn is_nonblocking(self) -> bool {
        self.file.row().flags().get().is_nonblocking()
    }
    /// When a call that waits looks again. With a least count the time runs only between bytes, and each begins it anew. Without one
    /// it runs from the start of the read.
    #[inline(always)]
    fn limit(self, now: Option<Moment>, until: Option<Moment>) -> Option<Moment> {
        let (settings, line) = (self.row.settings(), self.row.line());
        let time = settings.key(key::TIME);
        if time == 0 {
            return None;
        }
        let anew = now.map(|now| now.after(Milliseconds(time as f64 * TENTH)));
        if settings.key(key::MIN) == 0 {
            return until.or(anew);
        }
        if readable(line) == 0 {
            return None;
        }
        if self.seen() == Some(Arrivals::of(line)) {
            until
        } else {
            anew
        }
    }
    #[inline(always)]
    fn wait(self, locked: Locked, until: Option<Moment>) -> Result<u32, Stop> {
        let Reading { me, file, row, .. } = self;
        let seen = wait_if_it_may(locked, me, file, row.read_wait())?;
        let reads = AtTerminal::Reads(Arrivals::of(row.line()));
        if !me.thread.at_terminal().is(reads) {
            locked.set(me.thread.at_terminal(), reads);
        }
        if !me.thread.reads_until().is(until) {
            locked.set(me.thread.reads_until(), until);
        }
        Err(look_again_at(me, seen, until))
    }
    /// Nobody types any more. A call that has waited gets what there is, or an error. A new one gets the end of the file.
    #[inline(always)]
    fn last(self, locked: Locked) -> Result<u32, Errno> {
        let is_later = self.step.is_later();
        if !is_later && self.seen().is_none() {
            return Ok(0);
        }
        let line = self.row.line();
        let is_line_mode = is_line_mode(self.row.settings());
        let there = if is_line_mode {
            finished_lines(line)
        } else {
            readable(line)
        };
        let is_over = there == 0 || is_later && is_line_mode && self.is_at_start();
        if is_over {
            return if is_later { Ok(0) } else { Err(Errno::EIO) };
        }
        Ok(if is_line_mode {
            self.take_line(locked)
        } else {
            self.take(locked, there, false)
        })
    }
    #[inline(always)]
    fn take_line(self, locked: Locked) -> u32 {
        let line = self.row.line();
        let end = self.row.line_ends().at(line.line_tail().get());
        let left = end.wrapping_sub(line.read_tail().get());
        self.take(locked, left, self.bytes >= left)
    }
    /// Hands over the first of `there` bytes.
    #[inline(always)]
    fn take(self, locked: Locked, there: u32, ends_line: bool) -> u32 {
        let Reading { me, file, row, .. } = self;
        let line = row.line();
        let count = self.bytes.min(there);
        let stage = me.area().stage();
        let (first, rest) = row.input().parts(line.read_tail().get(), count);
        stage.take(first);
        stage.part(first.len(), rest.len()).take(rest);
        keep(locked, me, file, self.step);
        forget(locked, me.thread);
        if ends_line {
            locked.add(line.line_tail(), 1);
        }
        if count > 0 {
            locked.add(line.read_tail(), count as i32);
        }
        // Before anybody types into the room that this leaves.
        row.save(locked, shown_end(row));
        count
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
    let is_mine = row.writer().is(Some(me.slot));
    if !is_mine && !row.writer().is(None) {
        let seen = wait_if_it_may(locked, me, file, row.room_wait())?;
        return Err(Stop::NotYet(seen));
    }
    let from = me.area().stage().part(0, bytes.min(STAGE_BYTES));
    let mut count = print(locked, row, from);
    let waits = !file.row().flags().get().is_nonblocking();
    if count == 0 && waits {
        want(locked, row, WRITER_ROOM.min(from.len() * 2));
        // The page makes room without the lock. It may have done so before it could see that somebody waits.
        count = print(locked, row, from);
    }
    if count == bytes {
        pass_on(locked, row);
        forget(locked, me.thread);
    } else if !is_mine && (count > 0 || waits) {
        locked.set(row.writer(), Some(me.slot));
        locked.set(me.thread.at_terminal(), AtTerminal::Writes);
    }
    if count > 0 {
        if count < bytes {
            hold(locked, me, file);
        }
        show(locked, terminal);
        return Ok(count);
    }
    let seen = wait_if_it_may(locked, me, file, row.room_wait())?;
    Err(Stop::NotYet(seen))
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
        wake_waiters(locked, row.room_wait());
    }
}

// For whoever asks whether it is ready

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
/// The list of those who want to print. It is woken when they can.
#[inline(always)]
pub fn wait_to_print(locked: Locked, terminal: TerminalId) -> &'static WaitList {
    const LEAST: u32 = 2;
    let row = terminal.row();
    want(locked, row, LEAST);
    // The page may have made room before it could see that. Then the note wakes whoever waits, once the lock is free.
    if can_write(row) {
        terminal.note(locked);
    }
    row.room_wait()
}

// The end of a call

/// The call of this thread is over, or a handler runs in the middle of it. On Linux too, a `read` that is made again after that
/// begins anew, and others may print meanwhile.
#[inline(always)]
pub fn end_call(locked: Locked, thread: Slot) {
    let row = thread.row();
    if row.at_terminal().is(AtTerminal::Nothing) {
        return;
    }
    thread_left(locked, thread);
    forget(locked, row);
}
/// The thread doesn't go on with its `write`: it has left, or its process is stopped. On Linux that ends the `write` too.
pub fn thread_left(locked: Locked, thread: Slot) {
    for terminal in TerminalId::first(TerminalId::MOST).map(TerminalId::row) {
        if terminal.writer().is(Some(thread)) {
            pass_on(locked, terminal);
        }
    }
}
