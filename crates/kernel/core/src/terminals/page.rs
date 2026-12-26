//! What the page does with a terminal that it holds. It types and looks without the lock, because it may not wait for it, and leaves
//! a note where somebody has to go on from there. Whoever has the lock next looks after the terminal, see `notes`.
use super::line::waiting;
use super::master::{self, show_to};
use super::notes::asked;
use super::open::{How, LOWEST, new_terminal, open_slave};
use super::sessions::hang_up;
use super::slave::{end_call, let_nobody_print};
use crate::calls::{Caller, begin};
use crate::ends::can_all_end;
use abi::layout::{Errno, Master, local_flag, output_flag, ring, terminal_number};
use abi::{Answer, Refusal, Small};
use ground::ids::{Fd, TerminalId};
use ground::lock;
use ground::tables::area::STAGE_BYTES;
use ground::tables::global;
use ground::tables::processes::Uid;

/// Types what the page has put onto its stage. Answers how many of these `bytes` there was room for.
#[unsafe(no_mangle)]
pub extern "C" fn type_keys(caller: u32, terminal: u32, bytes: u32) -> u32 {
    let terminal = TerminalId::at(terminal);
    let row = terminal.row();
    let raw_head = row.ends().raw_head();
    let head = raw_head.load();
    // Whoever takes keys right now may end, and then they are back.
    let taken = row.ends().taken().load();
    let room = ring::RAW.saturating_sub(head.wrapping_sub(taken));
    let count = bytes.min(STAGE_BYTES).min(room);
    if count == 0 {
        return 0;
    }
    let stage = Caller::of(caller).area().stage();
    let (first, rest) = row.raw().parts(head, count);
    first.take(stage.part(0, first.len()));
    rest.take(stage.part(first.len(), rest.len()));
    // Only the page types here, and whoever takes the keys does so up to this word.
    raw_head.without_lock().store(head.wrapping_add(count));
    terminal.note_without_lock();
    count
}
/// What was printed and nobody has seen yet goes onto the page's stage, up to `bytes` of it. Answers how much that is.
#[unsafe(no_mangle)]
pub extern "C" fn look_at_terminal(caller: u32, terminal: u32, bytes: u32) -> u32 {
    let terminal = TerminalId::at(terminal);
    let row = terminal.row();
    let out_tail = row.ends().out_tail();
    let stage = Caller::of(caller).area().stage();
    loop {
        let tail = out_tail.load();
        let there = row.ends().shown().load().wrapping_sub(tail);
        // A program that throws the output away moves both words, one after the other.
        let count = if there > ring::OUT { 0 } else { there };
        let count = count.min(bytes).min(STAGE_BYTES);
        if count == 0 {
            return 0;
        }
        let (first, rest) = row.output().parts(tail, count);
        stage.take(first);
        stage.part(first.len(), rest.len()).take(rest);
        // It fails when a program has thrown the output away meanwhile, and what is there now comes in another round.
        if !out_tail
            .without_lock()
            .replace(tail, tail.wrapping_add(count))
        {
            continue;
        }
        // There is room now for whoever waits to print, or for the echo of keys that are not through yet.
        if row.wanted().load() != 0 || waiting(row) > 0 {
            terminal.note_without_lock();
        }
        return count;
    }
}
/// The terminal gets this size, in letters, as soon as somebody has the lock.
#[unsafe(no_mangle)]
pub extern "C" fn ask_size(terminal: u32, rows: u32, columns: u32) {
    let terminal = TerminalId::at(terminal);
    let word = terminal.row().asked_size();
    word.without_lock().store(asked(rows, columns));
    terminal.note_without_lock();
}
/// Nobody types or looks any more.
#[unsafe(no_mangle)]
pub extern "C" fn ask_end(terminal: u32) {
    let terminal = TerminalId::at(terminal);
    terminal.row().asked_end().without_lock().store(true);
    terminal.note_without_lock();
}
/// Whether a program has had it open, and none has now.
#[unsafe(no_mangle)]
pub extern "C" fn has_left(terminal: u32) -> u32 {
    master::is_left(TerminalId::at(terminal).row()) as u32
}

/// The number of a terminal.
struct Number(u32);
impl Small for Number {
    #[inline(always)]
    fn small(self) -> u32 {
        self.0
    }
}
/// A terminal that the page holds, with this size in letters. Answers its number. One that is `unseen` shows output as it was written,
/// and its input is over from the start.
///
/// In a booted system no other one that is seen gets the number of the console, also when that was closed. `/dev/console` would lead
/// to it.
#[unsafe(no_mangle)]
pub extern "C" fn make_terminal(
    caller: u32,
    rows: u32,
    columns: u32,
    owner: i32,
    unseen: u32,
) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let spares_console = unseen == 0 && !global::first().is(None);
        let from = if spares_console {
            terminal_number::CONSOLE + 1
        } else {
            LOWEST
        };
        let terminal = new_terminal(locked, from, Master::Page, Uid(owner))?;
        let row = terminal.row();
        locked.set(row.rows(), rows);
        locked.set(row.columns(), columns);
        if unseen != 0 {
            let settings = row.settings();
            let (output, local) = (settings.output(), settings.local());
            locked.set(output, output.get() & !output_flag::OPOST);
            locked.set(local, local.get() & !local_flag::ECHO);
            locked.set(row.input_over(), true);
        }
        Ok::<Number, Refusal>(Number(terminal.index()))
    })
    .into()
}
/// A descriptor for the side that programs have, in the bits of `layout::pty_flag`.
#[unsafe(no_mangle)]
pub extern "C" fn open_side(caller: u32, terminal: u32, flags: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let terminal = TerminalId::from_number(terminal as i32).ok_or(Errno::EIO)?;
        Ok::<Fd, Refusal>(open_slave(locked, me, terminal, How::from_number(flags)?)?)
    })
    .into()
}
/// Takes what was printed and not seen, as much as the stage holds, and answers how much that is. When it is less, there was no more,
/// and the terminal is hung up in the same change. So nothing can come after it.
///
/// Until then nobody else prints, or a program that goes on for ever would keep the page here.
#[unsafe(no_mangle)]
pub extern "C" fn take_rest(caller: u32, terminal: u32) -> Answer {
    let terminal = TerminalId::at(terminal);
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        // Whoever hears of the hang-up may end here.
        if !can_all_end(locked.quiet()) {
            return Err(Refusal::NotHere);
        }
        let count = show_to(locked, me, terminal.row(), STAGE_BYTES);
        if count == STAGE_BYTES {
            let_nobody_print(locked, me, terminal.row());
        } else {
            end_call(locked, me.slot);
            hang_up(locked, terminal);
        }
        Ok(Number(count))
    })
    .into()
}
