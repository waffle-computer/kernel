//! Terminals: a pair of sides, one for the programs that run in it and one for whoever types and looks. That is the page, or a
//! program that has the master.
//!
//! `line` and `screen` have the rules: line editing, echo, signals from keys, and what becomes of output. They work on the row of a
//! terminal and its rings and know no program, so the page's own calls can use them as well.
//!
//! The page never waits for the lock. It types and looks without it and leaves a note, and whoever has the lock next looks after the
//! terminal, see `notes`.
mod line;
mod master;
mod names;
mod notes;
mod open;
mod page;
mod screen;
mod sessions;
mod settings;
mod slave;

pub use master::{has_output, is_left, takes_keys};
pub use names::{
    TerminalName, behind, may_use, say_name, set_mode, set_open_mode, tell_named, tell_open,
    tell_rights,
};
pub use notes::note_all;
pub use open::{close_slave, open_named};
pub use sessions::{control, for_new_session, hang_up as close_master, leader_ends, leads};
pub use slave::{can_print, can_read, end_call, is_hung_up, wait_to_print};

use crate::calls::{Caller, begin};
use crate::ends::can_all_end;
use crate::held::{Step, opened};
use abi::layout::{Errno, FileKind};
use abi::{Refusal, Reply, Stop};
use ground::host;
use ground::ids::FileId;
use ground::lock::{self, Locked, Outside};

/// Which side of a terminal an open file is.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Side {
    Slave,
    Master,
}
#[inline(always)]
fn side_of(file: FileId) -> Result<Side, Refusal> {
    match file.row().kind().get() {
        Some(FileKind::Tty) => Ok(Side::Slave),
        Some(FileKind::Master) => Ok(Side::Master),
        _ => Err(Refusal::NotHere),
    }
}
/// Keys that nobody has looked at yet may send a signal, and so may `is_more`, what else the call does. `NOT_HERE` when that could
/// end somebody whose end is for TypeScript.
#[inline(always)]
fn can_signal(locked: Locked, file: FileId, is_more: bool) -> Result<(), Refusal> {
    let sends = is_more || line::waiting(file.row().terminal().get().row()) > 0;
    if sends && !can_all_end(locked.quiet()) {
        return Err(Refusal::NotHere);
    }
    Ok(())
}

/// The open file of a call. An exception may have ended an earlier one of the thread, and nobody has said so. That one's turn to print
/// ends here at the latest.
#[inline(always)]
fn begun_on(locked: Locked, me: Caller, fd: i32, step: Step) -> Result<FileId, Refusal> {
    if !step.goes_on() {
        end_call(locked, me.slot);
    }
    opened(me, fd, step)
}

/// Up to `bytes` onto the stage. A function of its own, so that the `read` of other files stays small.
#[inline(never)]
pub fn read(caller: u32, fd: i32, bytes: u32, step: Step) -> Reply {
    let (me, mut outside) = begin(caller);
    read_side(&mut outside, me, fd, bytes, step).into()
}
#[inline(always)]
fn read_side(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    let needs_clock = slave::needs_clock(me, opened(me, fd, step)?, step);
    let now = if needs_clock {
        Some(host::moment(outside))
    } else {
        None
    };
    lock::with(outside, me.worker, |locked| {
        let file = begun_on(locked, me, fd, step)?;
        let side = side_of(file)?;
        if !file.row().flags().get().may_read() {
            return Err(Errno::EBADF.into());
        }
        can_signal(locked, file, false)?;
        match side {
            Side::Slave => slave::read(locked, me, file, bytes, step, now),
            Side::Master => master::read(locked, me, file, bytes, step),
        }
    })
}
/// What is on the stage, or as much as there is room for. `bytes` is all that the call still has.
#[inline(never)]
pub fn write(caller: u32, fd: i32, bytes: u32, step: Step) -> Reply {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let file = begun_on(locked, me, fd, step)?;
        let side = side_of(file)?;
        if !file.row().flags().get().may_write() {
            return Err(Errno::EBADF.into());
        }
        can_signal(locked, file, side == Side::Master)?;
        match side {
            Side::Slave => slave::write(locked, me, file, bytes),
            Side::Master => master::write(locked, me, file, bytes),
        }
    })
    .into()
}
