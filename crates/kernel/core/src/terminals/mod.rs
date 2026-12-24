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
mod notes;
mod open;
mod screen;
mod sessions;
mod settings;
mod slave;

pub use line::has_input;
pub use master::{has_output, is_left, takes_keys};
pub use open::{close_slave, open_named};
pub use sessions::{hang_up as close_master, leader_ends};
pub use slave::{can_print, end_call, is_hung_up, thread_left, wait_to_print};

use crate::calls::Caller;
use crate::ends::can_others_end;
use crate::held::{Step, opened};
use abi::layout::FileKind;
use abi::{Refusal, Stop};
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
    if sends && !can_others_end(locked.quiet()) {
        return Err(Refusal::NotHere);
    }
    Ok(())
}
/// Whether a call goes to a terminal, as it seems without the lock.
#[inline(always)]
pub fn is_side(me: Caller, fd: i32, step: Step) -> bool {
    opened(me, fd, step).and_then(side_of).is_ok()
}

/// Up to `bytes` onto the stage.
#[inline(always)]
pub fn read(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    let needs_clock = slave::needs_clock(me, opened(me, fd, step)?);
    let now = if needs_clock {
        Some(host::moment(outside))
    } else {
        None
    };
    lock::with(outside, me.worker, |locked| {
        let file = opened(me, fd, step)?;
        let side = side_of(file)?;
        if !file.row().flags().get().may_read() {
            return Err(Refusal::NotHere.into());
        }
        can_signal(locked, file, false)?;
        match side {
            Side::Slave => slave::read(locked, me, file, bytes, step, now),
            Side::Master => master::read(locked, me, file, bytes, step),
        }
    })
}
/// The first `bytes` of the stage, or as many as there is room for.
#[inline(always)]
pub fn write(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    lock::with(outside, me.worker, |locked| {
        let file = opened(me, fd, step)?;
        let side = side_of(file)?;
        if !file.row().flags().get().may_write() {
            return Err(Refusal::NotHere.into());
        }
        can_signal(locked, file, side == Side::Master)?;
        match side {
            Side::Slave => slave::write(locked, me, file, bytes, step),
            Side::Master => master::write(locked, me, file, bytes, step),
        }
    })
}
