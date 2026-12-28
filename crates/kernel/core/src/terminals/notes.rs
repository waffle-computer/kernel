//! What follows from a change of a terminal, and the notes that the page leaves.
use super::line::{has_input, is_through};
use super::screen::{is_stopped, room, shown_end, visible};
use super::sessions::{Size, hang_up, resize};
use crate::calls::begin;
use crate::names::next_to_free;
use crate::waits::wake_waiters;
use abi::layout::Master;
use abi::{Answer, Refusal};
use ground::ids::TerminalId;
use ground::lock::{self, Locked};
use ground::tables::terminals::noted;

/// What `act` sends may end a program that has the last use of a deleted file. Whoever looks after the terminal, as with any note,
/// frees that too. The call itself doesn't say so.
#[inline(always)]
pub fn noting_ends(locked: Locked, terminal: TerminalId, act: impl FnOnce()) {
    let before = next_to_free(locked);
    act();
    if next_to_free(locked) != before {
        terminal.note(locked);
    }
}
/// Input was read or thrown away, or output was, or somebody has typed. More typed bytes may fit now.
#[inline(never)]
pub fn go_on(locked: Locked, terminal: TerminalId) {
    let row = terminal.row();
    let arrived = row.line().arrived().get();
    noting_ends(locked, terminal, || {
        if !is_through(locked, terminal) {
            terminal.note(locked);
        }
    });
    if !row.line().arrived().is(arrived) || has_input(row) {
        wake_waiters(locked, row.read_wait());
    }
    if row.master().is(Master::Program) {
        wake_waiters(locked, row.master_wait());
    }
    show(locked, terminal);
}
/// Tells whoever looks that there is output, and writers that there is room.
pub fn show(locked: Locked, terminal: TerminalId) {
    let row = terminal.row();
    let wanted = row.wanted().get();
    if wanted > 0 && room(row) >= wanted && !is_stopped(row) {
        locked.set(row.wanted(), 0);
        wake_waiters(locked, row.room_wait());
    }
    if visible(row) == 0 {
        return;
    }
    wake_waiters(locked, row.master_wait());
    show_page(locked, terminal);
}
#[inline(always)]
pub fn show_page(locked: Locked, terminal: TerminalId) {
    if terminal.row().master().is(Master::Page) && terminal.show(locked) {
        locked.wake_screen();
    }
}
/// The same, also when the page should know it already.
#[inline(always)]
fn show_page_again(locked: Locked, terminal: TerminalId) {
    if terminal.row().master().is(Master::Page) {
        terminal.show(locked);
        locked.wake_screen();
    }
}

/// Whoever was looking after a terminal is gone, and nobody knows which one that was. The page looks too: it may not have heard of
/// output, or of room for more keys.
pub fn note_all(locked: Locked) {
    for terminal in TerminalId::first(TerminalId::MOST) {
        if terminal.row().is_used().get() {
            terminal.note(locked);
            show_page_again(locked, terminal);
        }
    }
}
/// Looks after the terminals that somebody has left a note about: the page, or a call that had done enough. Whoever gives the lock
/// back makes this call until there are no more. `BUSY` when somebody else has the lock by then, who does it after that.
#[unsafe(no_mangle)]
pub extern "C" fn look_after(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        serve_all(locked);
        Ok::<_, Refusal>(())
    })
    .into()
}
/// One batch only. Notes left while serving this batch go to whoever drops the lock.
pub(super) fn serve_all(locked: Locked) {
    let noted = noted(locked);
    for terminal in TerminalId::first(TerminalId::MOST) {
        if noted.has(terminal) && terminal.row().is_used().get() {
            serve(locked, terminal);
        }
    }
}
#[inline(always)]
fn serve(locked: Locked, terminal: TerminalId) {
    let row = terminal.row();
    let asked = row.asked_size().load();
    if let Some(size) = size_of(asked) {
        resize(locked, terminal, size);
        // Only a size that is there for good is forgotten. Whoever ends before that leaves it to the next one.
        locked.savepoint();
        row.asked_size().without_lock().replace(asked, 0);
    }
    // Somebody may have ended before they could say up to where the output may be read, and which keys are taken.
    let taken = row.ends().taken().load();
    row.save(locked, shown_end(row));
    if !row.ends().taken().is(taken) {
        show_page(locked, terminal);
    }
    go_on(locked, terminal);
    if row.asked_end().load() && !row.master().is(Master::Nobody) {
        hang_up(locked, terminal);
    }
}
/// The page asks with the columns plus one, and from bit 16 on the rows.
#[inline(always)]
pub fn asked(rows: u32, columns: u32) -> u32 {
    rows << 16 | (columns + 1)
}
#[inline(always)]
fn size_of(asked: u32) -> Option<Size> {
    if asked == 0 {
        return None;
    }
    let columns = (asked & 0xffff).wrapping_sub(1);
    Some(Size {
        letters: asked >> 16 | columns << 16,
        points: 0,
    })
}
