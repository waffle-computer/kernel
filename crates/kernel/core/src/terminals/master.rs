//! `read` and `write` of a program that has the side that types and looks.
use super::line::waiting;
use super::notes::go_on;
use super::screen::visible;
use crate::calls::Caller;
use crate::held::{Step, hold, keep};
use crate::waits::wait_if_it_may;
use abi::Stop;
use abi::layout::{Errno, ring};
use ground::ids::FileId;
use ground::lock::Locked;
use ground::tables::area::STAGE_BYTES;
use ground::tables::terminals::Terminal;

/// What was printed goes onto the stage, up to `bytes` of it.
#[inline(always)]
pub fn read(locked: Locked, me: Caller, file: FileId, bytes: u32, step: Step) -> Result<u32, Stop> {
    let terminal = file.row().terminal().get();
    let row = terminal.row();
    if visible(row) == 0 {
        if step.is_later() {
            return Ok(0);
        }
        if is_left(row) {
            return Err(Errno::EIO.into());
        }
        let seen = wait_if_it_may(locked, me, file, row.master_wait())?;
        return Err(Stop::NotYet(seen));
    }
    let count = show_to(locked, me, row, bytes);
    keep(locked, me, file, step);
    // Before anybody prints into the room that this leaves.
    locked.savepoint();
    go_on(locked, terminal);
    Ok(count)
}
/// Puts output that nobody has seen yet onto the stage, up to `bytes` of it, and answers how much that is.
#[inline(always)]
pub fn show_to(locked: Locked, me: Caller, row: &Terminal, bytes: u32) -> u32 {
    let out_tail = row.ends().out_tail();
    let count = visible(row).min(bytes).min(STAGE_BYTES);
    let stage = me.area().stage();
    let (first, rest) = row.output().parts(out_tail.load(), count);
    stage.take(first);
    stage.part(first.len(), rest.len()).take(rest);
    locked.add(out_tail, count as i32);
    count
}
/// Whether there is something to look at, and whether there is room for keys.
#[inline(always)]
pub fn has_output(row: &Terminal) -> bool {
    visible(row) > 0
}
#[inline(always)]
pub fn takes_keys(row: &Terminal) -> bool {
    waiting(row) < ring::RAW
}
/// Whether a program has had the other side open, and none has now.
#[inline(always)]
pub fn is_left(row: &Terminal) -> bool {
    row.had_slave().get() && row.slaves().is(0)
}
/// Types what is on the stage, or as much as there is room for. `bytes` is all that the call still has.
#[inline(always)]
pub fn write(locked: Locked, me: Caller, file: FileId, bytes: u32) -> Result<u32, Stop> {
    let terminal = file.row().terminal().get();
    let row = terminal.row();
    let raw_head = row.ends().raw_head();
    let head = raw_head.get();
    let room = ring::RAW.saturating_sub(head.wrapping_sub(row.line().raw_tail().get()));
    let count = bytes.min(STAGE_BYTES).min(room);
    if count == 0 {
        // The descriptor may have changed sides since the check for an empty write.
        if bytes == 0 {
            return Ok(0);
        }
        let seen = wait_if_it_may(locked, me, file, row.master_wait())?;
        return Err(Stop::NotYet(seen));
    }
    let stage = me.area().stage();
    let (first, rest) = row.raw().parts(head, count);
    first.take(stage.part(0, first.len()));
    rest.take(stage.part(first.len(), rest.len()));
    if count < bytes {
        hold(locked, me, file);
    }
    locked.add(raw_head, count as i32);
    go_on(locked, terminal);
    Ok(count)
}
