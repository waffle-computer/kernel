//! The rules of a line: what each typed byte does to it, and what new settings do. They need the lock and no program, so whoever
//! has the lock can apply them, for any terminal.
use super::notes::show_page;
use super::screen::{
    ascii, emit, has, has_echoed, has_shown_erased, is_continuation, is_muted, is_stopped,
    output_length, room, send, shown_end, typed, typed_byte,
};
use crate::groups::signal_group;
use abi::layout::{
    Flow, FlowCall, Flush, Master, control_character as key, input_flag, local_flag, pty, ring,
};
use ascii::{BEL, BS, CARET, CR, LF};
use ground::bytes::Bytes;
use ground::ids::TerminalId;
use ground::lock::Locked;
use ground::tables::processes::Signal;
use ground::tables::terminals::{Edit, Editing, Line, Settings, Terminal};

const WORD: u32 = 4;

/// So many typed bytes go through the rules before others may have the lock.
const WORK: i32 = 512;
/// What was typed is shown in pieces of this many bytes.
const ECHO_BYTES: u32 = 256;
const SEVEN_BITS: u8 = 0x7f;
const DISABLED: u8 = pty::DISABLED as u8;

// Questions

#[inline(always)]
pub fn is_line_mode(settings: &Settings) -> bool {
    has(settings.local().get(), local_flag::ICANON)
}
/// Finished input that nobody has read.
#[inline(always)]
pub fn readable(line: &Line) -> u32 {
    line.read_head().get().wrapping_sub(line.read_tail().get())
}
#[inline(always)]
pub fn finished_lines(line: &Line) -> u32 {
    line.line_head().get().wrapping_sub(line.line_tail().get())
}
/// Typed bytes that the rules have not seen yet.
#[inline(always)]
pub fn waiting(terminal: &Terminal) -> u32 {
    let head = terminal.ends().raw_head().load();
    head.wrapping_sub(terminal.line().raw_tail().get())
}
/// Whether a `read` would return at once with input.
#[inline(always)]
pub fn has_input(terminal: &Terminal) -> bool {
    let (settings, line) = (terminal.settings(), terminal.line());
    if is_line_mode(settings) {
        return finished_lines(line) > 0;
    }
    let least = if settings.key(key::TIME) > 0 {
        1
    } else {
        settings.key(key::MIN).max(1)
    };
    readable(line) >= least as u32
}

// Typed bytes

/// What became of a typed byte.
enum Taken {
    /// It waits for room, and so do all that follow it.
    Not,
    Yes,
    /// It was the key for this signal.
    Signals(Signal),
}
impl Taken {
    #[inline(always)]
    fn is(is_taken: bool) -> Taken {
        if is_taken { Taken::Yes } else { Taken::Not }
    }
}

/// Takes typed bytes in their order, until one has to wait for room. False when others shall have the lock first, and there is more.
#[inline(never)]
pub fn is_through(locked: Locked, id: TerminalId) -> bool {
    let terminal = id.row();
    if waiting(terminal) == 0 {
        return true;
    }
    let first = terminal.line().raw_tail().get();
    let mut editing = Editing::begin(locked, terminal);
    if !is_stopped(terminal) {
        mark(editing.line());
    }
    let line = terminal.line();
    let mut work = WORK;
    while work > 0 && waiting(terminal) > 0 {
        let raw_tail = line.raw_tail().get();
        let (edited, printed) = (line.edit_head().get(), line.out_head().get());
        let taken = take(&mut editing, terminal.raw().byte(raw_tail));
        if let Taken::Not = taken {
            let before = keys_before_signal(terminal);
            if before == 0 {
                break;
            }
            // They are typed for nobody, because the signal key throws them away.
            editing
                .line()
                .put(Line::raw_tail, raw_tail.wrapping_add(before));
            editing.line().put(Line::literal, false);
            continue;
        }
        editing.line().put(Line::raw_tail, raw_tail.wrapping_add(1));
        let head = line.out_head().get();
        if head.wrapping_sub(line.mark_at().get()) >= ECHO_BYTES {
            mark(editing.line());
        }
        let shorter = (edited.wrapping_sub(line.edit_head().get()) as i32).max(0);
        // One key can show a long line anew.
        work -= 1 + shorter + (head.wrapping_sub(printed) as i32).max(0) / 4;
        if let Taken::Signals(signal) = taken {
            // The key goes away in the same step that sends the signal.
            signal_group(locked, terminal.foreground().get(), signal, None);
            editing.save(shown_so_far(terminal));
        }
        // What follows goes where the bytes were that an undo would bring back.
        if shorter > 0 {
            editing.save(shown_so_far(terminal));
        }
    }
    editing.end(shown_end(terminal));
    let typed = terminal.ends().raw_head().load().wrapping_sub(first);
    if typed >= ring::RAW && !line.raw_tail().is(first) {
        // The page may have more than there was room for, and goes on now.
        show_page(locked, id);
    }
    work > 0 || waiting(terminal) == 0
}
/// The first of the keys that the page has typed waits for room for its echo. On Linux no key does, so a signal key behind it has to
/// be found here. So many keys are before that one, or 0 if there is none, or if it would not throw them away.
#[inline(never)]
fn keys_before_signal(terminal: &Terminal) -> u32 {
    let (settings, line) = (terminal.settings(), terminal.line());
    let (input, local) = (settings.input().get(), settings.local().get());
    let throws = local & (local_flag::ISIG | local_flag::NOFLSH) == local_flag::ISIG;
    if !throws || !takes_input(terminal) {
        return 0;
    }
    let quotes = is_line_mode(settings) && has(local, local_flag::IEXTEN);
    let mut is_quoted = line.literal().get();
    let first = line.raw_tail().get();
    for index in 0..waiting(terminal) {
        let key = stripped(input, terminal.raw().byte(first.wrapping_add(index)));
        if !is_quoted && signal_of(settings, key).is_some() {
            return index;
        }
        let is_quote = mapped(input, key).is_some_and(|key| is_key(settings, key::LNEXT, key));
        is_quoted = !is_quoted && quotes && is_quote;
    }
    0
}
/// Whether there is room for one more byte of input.
#[inline(always)]
fn takes_input(terminal: &Terminal) -> bool {
    let line = terminal.line();
    if is_line_mode(terminal.settings()) {
        takes_line(line, typed(line) + 1)
    } else {
        readable(line) < ring::READABLE
    }
}
/// Echo behind the mark can still be taken back, so nobody may see it yet.
#[inline(always)]
fn shown_so_far(terminal: &Terminal) -> u32 {
    let line = terminal.line();
    if is_stopped(terminal) {
        line.stop_at().get()
    } else {
        line.mark_at().get()
    }
}
#[inline(always)]
fn mark(line: Edit) {
    let state = line.line();
    let (head, column, origin) = (
        state.out_head().get(),
        state.column().get(),
        state.origin().get(),
    );
    line.put(Line::mark_at, head);
    line.put(Line::mark_column, column);
    line.put(Line::mark_origin, origin);
}
#[inline(always)]
fn back_to_mark(line: Edit) {
    let state = line.line();
    let (head, column, origin) = (
        state.mark_at().get(),
        state.mark_column().get(),
        state.mark_origin().get(),
    );
    line.put(Line::out_head, head);
    line.put(Line::column, column);
    line.put(Line::origin, origin);
}
fn restart(line: Edit) {
    if is_stopped(&line) && !is_held(&line) {
        line.put(Line::flow, Flow::Running);
        mark(line);
    }
}
/// A program has stopped the output with `tcflow`. No key starts it again, only that program.
#[inline(always)]
fn is_held(terminal: &Terminal) -> bool {
    let flow = terminal.line().flow();
    flow.is(Flow::Held) || flow.is(Flow::HeldMuted)
}
/// Whether a key goes on without its echo, for which there is no room. To wait for room in stopped output would keep the key that
/// starts it again from being read. And a program that types may never look, so there the key goes on too, as on Linux. That keeps up
/// to 4 KiB of such echo for later, which would need room of its own here. Only the page always looks, so there the key waits and
/// nothing is missing on the screen.
#[inline(always)]
fn has_muted(line: Edit) -> bool {
    if !is_stopped(&line) {
        return !line.master().is(Master::Page);
    }
    let muted = if is_held(&line) {
        Flow::HeldMuted
    } else {
        Flow::Muted
    };
    line.put(Line::flow, muted);
    true
}

#[inline(always)]
fn take(editing: &mut Editing, raw: u8) -> Taken {
    let line = editing.line();
    let settings = line.settings();
    let (input, local) = (settings.input().get(), settings.local().get());
    let byte = stripped(input, raw);
    if line.line().literal().get() {
        let is_taken = is_added(line, byte, has(local, local_flag::ECHO));
        if is_taken {
            line.put(Line::literal, false);
        }
        return Taken::is(is_taken);
    }
    if has(input, input_flag::IXON) && has_changed_flow(line, byte) {
        return Taken::Yes;
    }
    // Asked for the byte that was typed, not for what the settings make of a return.
    let signal = signal_of(settings, byte).filter(|_| has(local, local_flag::ISIG));
    if let Some(signal) = signal {
        take_signal_key(editing, byte);
        return Taken::Signals(signal);
    }
    if has(input, input_flag::IXANY) {
        restart(line);
    }
    let Some(mapped) = mapped(input, byte) else {
        return Taken::Yes;
    };
    Taken::is(if is_line_mode(settings) {
        is_edited(line, mapped)
    } else {
        is_added_raw(line, mapped, byte)
    })
}
#[inline(always)]
fn stripped(input: i32, byte: u8) -> u8 {
    if has(input, input_flag::ISTRIP) {
        byte & SEVEN_BITS
    } else {
        byte
    }
}
/// Nothing for a byte that the settings leave out.
#[inline(always)]
fn mapped(input: i32, byte: u8) -> Option<u8> {
    match byte {
        CR if has(input, input_flag::IGNCR) => None,
        CR if has(input, input_flag::ICRNL) => Some(LF),
        LF if has(input, input_flag::INLCR) => Some(CR),
        _ => Some(byte),
    }
}
#[inline(always)]
fn is_key(settings: &Settings, which: i32, byte: u8) -> bool {
    byte != DISABLED && byte == settings.key(which)
}
#[inline(always)]
fn has_changed_flow(line: Edit, byte: u8) -> bool {
    let settings = line.settings();
    if is_key(settings, key::START, byte) {
        restart(line);
        return true;
    }
    if !is_key(settings, key::STOP, byte) {
        return false;
    }
    if !is_stopped(&line) {
        line.put(Line::stop_at, line.line().mark_at().get());
        line.put(Line::flow, Flow::Stopped);
    }
    true
}
#[inline(always)]
fn signal_of(settings: &Settings, byte: u8) -> Option<Signal> {
    if is_key(settings, key::INTR, byte) {
        Some(Signal::INT)
    } else if is_key(settings, key::QUIT, byte) {
        Some(Signal::QUIT)
    } else if is_key(settings, key::SUSP, byte) {
        Some(Signal::TSTP)
    } else {
        None
    }
}
/// The signal never waits for its echo.
#[inline(always)]
fn take_signal_key(editing: &mut Editing, byte: u8) {
    let terminal = editing.terminal();
    let local = terminal.settings().local().get();
    let flushes = !has(local, local_flag::NOFLSH);
    if flushes {
        drop_input(editing.line());
        back_to_mark(editing.line());
        // The echo goes over what an undo would bring back.
        editing.save(shown_so_far(terminal));
    }
    restart(editing.line());
    let shows = |line: Edit| !has(local, local_flag::ECHO) || has_echoed(line, byte, byte == LF, 0);
    if shows(editing.line()) || !flushes {
        return;
    }
    // On Linux the key throws away the output that nobody has seen, too. Here only when its echo needs the room.
    let end = shown_so_far(terminal);
    editing.save(end);
    drop_output(terminal, end);
    shows(editing.line());
}
/// Everything that may be seen, which ends there.
#[inline(always)]
fn drop_output(terminal: &Terminal, end: u32) {
    // The page moves this too, and without the lock. When it is in the middle of that, it finds out and looks again.
    terminal.ends().out_tail().without_lock().store(end);
}
/// Finished lines and the one that is being typed.
#[inline(always)]
fn drop_input(line: Edit) {
    let state = line.line();
    let end = state.edit_head().get();
    line.put(Line::line_tail, state.line_head().get());
    line.put(Line::read_tail, end);
    line.put(Line::read_head, end);
}

// Line mode

/// Puts a byte behind the line.
#[inline(always)]
fn append(line: Edit, byte: u8) {
    let at = line.line().edit_head().get();
    line.input().put(at, byte);
    line.put(Line::edit_head, at.wrapping_add(1));
}
/// Each of these answers whether the key is through, and does nothing when it has to wait for room.
#[inline(always)]
fn is_edited(line: Edit, byte: u8) -> bool {
    let settings = line.settings();
    let local = settings.local().get();
    let is = |which: i32| is_key(settings, which, byte);
    let shows = has(local, local_flag::ECHO);
    let echoes = shows && !is_muted(&line);
    let is_extended = has(local, local_flag::IEXTEN);
    if is(key::ERASE) {
        return is_erased(line, byte, echoes, false);
    }
    let is_kill = is(key::KILL);
    if (is_extended || is_kill) && is(key::WERASE) {
        return is_erased(line, byte, echoes, true);
    }
    if is_kill {
        return is_killed(line, byte, echoes);
    }
    if is_extended && is(key::LNEXT) {
        return is_quoted(line, echoes && has(local, local_flag::ECHOCTL));
    }
    if is_extended && shows && is(key::REPRINT) {
        return !echoes || is_shown_again(line, byte) || has_muted(line);
    }
    if is(key::EOF) {
        return is_ended(line);
    }
    if byte == LF || is(key::EOL) {
        let echoes = echoes || byte == LF && has(local, local_flag::ECHONL);
        return is_line_ended(line, byte, echoes);
    }
    is_added(line, byte, echoes)
}
#[inline(never)]
fn is_added(line: Edit, byte: u8, echoes: bool) -> bool {
    // The line that was being typed when the mode changed counts as finished, and that can be more than finished lines have room for.
    // Behind it a whole line would run over what nobody has read.
    if readable(line.line()) > ring::READABLE {
        return false;
    }
    let length = typed(line.line());
    if length >= ring::LINE - 1 {
        return is_refused(line);
    }
    if echoes && !is_echoed(line, byte, byte == LF, length == 0) {
        return false;
    }
    append(line, byte);
    true
}
/// The line is as long as one may be.
#[inline(always)]
fn is_refused(line: Edit) -> bool {
    let rings = has(line.settings().input().get(), input_flag::IMAXBEL) && !is_muted(&line);
    if !rings {
        return true;
    }
    if room(&line) < 1 {
        return has_muted(line);
    }
    emit(line, BEL);
    mark(line);
    true
}
/// The next key is taken as it is.
#[inline(always)]
fn is_quoted(line: Edit, is_shown: bool) -> bool {
    if is_shown && room(&line) >= 2 {
        emit(line, CARET);
        emit(line, BS);
    } else if is_shown && !has_muted(line) {
        return false;
    }
    line.put(Line::literal, true);
    true
}
#[inline(always)]
fn finish_line(line: Edit) {
    let state = line.line();
    let (end, head) = (state.edit_head().get(), state.line_head().get());
    line.line_ends().put(head, end);
    line.put(Line::read_head, end);
    line.put(Line::line_head, head.wrapping_add(1));
    note_arrival(line);
}
#[inline(always)]
fn note_arrival(line: Edit) {
    let arrived = line.line().arrived().get();
    line.put(Line::arrived, arrived.wrapping_add(1));
}
/// Whether one more line with so many bytes has room.
#[inline(always)]
fn takes_line(line: &Line, bytes: u32) -> bool {
    finished_lines(line) < ring::LINES && (bytes == 0 || readable(line) + bytes <= ring::READABLE)
}
#[inline(always)]
fn is_ended(line: Edit) -> bool {
    let state = line.line();
    if !takes_line(state, typed(state)) {
        return false;
    }
    finish_line(line);
    true
}
#[inline(always)]
fn is_line_ended(line: Edit, byte: u8, echoes: bool) -> bool {
    let state = line.line();
    if !takes_line(state, typed(state) + 1) {
        return false;
    }
    if echoes && !is_muted(&line) {
        let output = line.settings().output().get();
        if output_length(output, byte, state.column().get()) <= room(&line) {
            emit(line, byte);
        } else if !has_muted(line) {
            return false;
        }
    }
    append(line, byte);
    finish_line(line);
    true
}
/// So many of the typed bytes stay.
#[inline(always)]
fn shorten(line: Edit, length: u32) {
    let first = line.line().read_head().get();
    line.put(Line::edit_head, first.wrapping_add(length));
}
#[inline(always)]
fn is_killed(line: Edit, byte: u8, echoes: bool) -> bool {
    if typed(line.line()) == 0 {
        return true;
    }
    if echoes && !has_shown_killed(line, byte) && !has_muted(line) {
        return false;
    }
    shorten(line, 0);
    true
}
/// The line goes off the screen, or it stays there behind the key, and the next one begins below it.
#[inline(always)]
fn has_shown_killed(line: Edit, byte: u8) -> bool {
    const WIPES: i32 = local_flag::ECHOE | local_flag::ECHOK | local_flag::ECHOKE;
    let settings = line.settings();
    let local = settings.local().get();
    if local & WIPES == WIPES {
        return has_shown_erased(line, 0);
    }
    let ends_line = has(local, local_flag::ECHOK);
    let more = if ends_line {
        output_length(settings.output().get(), LF, 0)
    } else {
        0
    };
    let is_shown = has_echoed(line, byte, byte == LF, more);
    if is_shown && ends_line {
        emit(line, LF);
    }
    is_shown
}
#[inline(always)]
fn is_erased(line: Edit, byte: u8, echoes: bool, is_word: bool) -> bool {
    let start = erase_start(&line, is_word);
    if start == typed(line.line()) {
        return true;
    }
    if echoes {
        let is_visual = is_word || has(line.settings().local().get(), local_flag::ECHOE);
        let is_shown = if is_visual {
            has_shown_erased(line, start)
        } else {
            has_echoed(line, byte, false, 0)
        };
        if !is_shown && !has_muted(line) {
            return false;
        }
    }
    shorten(line, start);
    true
}
/// Where the last letter or word of the typed line begins.
#[inline(never)]
fn erase_start(terminal: &Terminal, is_word: bool) -> u32 {
    let mut start = typed(terminal.line());
    let mut is_in_word = false;
    for index in (0..start).rev() {
        let byte = typed_byte(terminal, index);
        // The rest of a letter. Without its first byte it stays.
        if is_continuation(terminal.settings(), byte) {
            continue;
        }
        if !is_word {
            return index;
        }
        let is_letter = is_word_byte(byte);
        if is_in_word && !is_letter {
            break;
        }
        is_in_word |= is_letter;
        start = index;
    }
    start
}
/// As Linux decides it, by the first byte of each letter. High bytes are letters but for the two signs of Latin-1.
#[inline(always)]
fn is_word_byte(byte: u8) -> bool {
    match byte {
        0xd7 | 0xf7 => false,
        0xc0.. => true,
        _ => byte.is_ascii_alphanumeric() || byte == b'_',
    }
}
/// The line once more, below itself.
#[inline(always)]
fn is_shown_again(line: Edit, key: u8) -> bool {
    let state = line.line();
    let (head, column, origin) = (
        state.out_head().get(),
        state.column().get(),
        state.origin().get(),
    );
    if has_shown_again(line, key) {
        return true;
    }
    line.put(Line::out_head, head);
    line.put(Line::column, column);
    line.put(Line::origin, origin);
    false
}
#[inline(always)]
fn has_shown_again(line: Edit, key: u8) -> bool {
    if !has_echoed(line, key, key == LF, 0) || !has_echoed(line, LF, false, 0) {
        return false;
    }
    for index in 0..typed(line.line()) {
        let byte = typed_byte(&line, index);
        if !has_echoed(line, byte, byte == LF, 0) {
            return false;
        }
    }
    true
}
/// The echo of a byte that goes into the input.
#[inline(always)]
fn is_echoed(line: Edit, byte: u8, is_literal: bool, starts_line: bool) -> bool {
    if is_muted(&line) {
        return true;
    }
    let state = line.line();
    let origin = state.origin().get();
    if starts_line {
        line.put(Line::origin, state.column().get());
    }
    if has_echoed(line, byte, is_literal, 0) {
        return true;
    }
    line.put(Line::origin, origin);
    has_muted(line)
}

// Raw mode

/// A line feed that was typed as such shows as ^J, one that stands for a carriage return as a new line. `typed` is the byte before
/// the settings changed it.
#[inline(always)]
fn is_added_raw(line: Edit, byte: u8, typed: u8) -> bool {
    if readable(line.line()) >= ring::READABLE {
        return false;
    }
    let echoes = has(line.settings().local().get(), local_flag::ECHO);
    if echoes && !is_echoed(line, byte, typed == LF, false) {
        return false;
    }
    append(line, byte);
    line.put(Line::read_head, line.line().edit_head().get());
    note_arrival(line);
    true
}

// Settings

/// New settings, as the words of `struct termios`.
#[inline(never)]
pub fn set(locked: Locked, terminal: &'static Terminal, from: &Bytes) {
    let (settings, line) = (terminal.settings(), terminal.line());
    let was_line_mode = is_line_mode(settings);
    for (index, word) in settings.words().iter().enumerate() {
        let next = from.word(index as u32 * WORD) as i32;
        if !word.is(next) {
            locked.set(word, next);
        }
    }
    let editing = Editing::begin(locked, terminal);
    let edit = editing.line();
    if !has(settings.input().get(), input_flag::IXON) {
        restart(edit);
    }
    let is_line_mode = is_line_mode(settings);
    if was_line_mode && !is_line_mode {
        edit.put(Line::literal, false);
        edit.put(Line::line_tail, line.line_head().get());
        if typed(line) > 0 {
            note_arrival(edit);
        }
        edit.put(Line::read_head, line.edit_head().get());
    }
    if !was_line_mode && is_line_mode && readable(line) > 0 {
        finish_line(edit);
    }
    editing.end(shown_end(terminal));
}
/// Stops or starts the output for a program, or sends the key for that to the other side.
#[inline(never)]
pub fn change_flow(locked: Locked, terminal: &'static Terminal, call: FlowCall) {
    let editing = Editing::begin(locked, terminal);
    let edit = editing.line();
    match call {
        FlowCall::Stop if is_held(terminal) => {}
        FlowCall::Stop => {
            // What is there by now can still be read.
            if !is_stopped(terminal) {
                mark(edit);
                edit.put(Line::stop_at, terminal.line().out_head().get());
            }
            let held = if is_muted(terminal) {
                Flow::HeldMuted
            } else {
                Flow::Held
            };
            edit.put(Line::flow, held);
        }
        FlowCall::Start => {
            if is_held(terminal) {
                edit.put(Line::flow, Flow::Running);
                mark(edit);
            }
        }
        FlowCall::SendStop => send_key(edit, key::STOP),
        FlowCall::SendStart => send_key(edit, key::START),
    }
    editing.end(shown_end(terminal));
}
/// Without room the key is lost, as on Linux.
#[inline(always)]
fn send_key(line: Edit, which: i32) {
    let byte = line.settings().key(which);
    if byte != DISABLED && room(&line) > 0 {
        send(line, byte);
    }
}
/// Throws away what nobody has read, or what nobody has seen. Keys that were typed before have their effect first, because one of
/// them may be a Ctrl-C. Those that no rule has seen by then stay.
#[inline(never)]
pub fn flush(locked: Locked, id: TerminalId, what: Flush) {
    if what != Flush::Output {
        is_through(locked, id);
    }
    let terminal = id.row();
    let editing = Editing::begin(locked, terminal);
    let edit = editing.line();
    let line = terminal.line();
    if what != Flush::Output {
        drop_input(edit);
    }
    let end = shown_end(terminal);
    if what == Flush::Input {
        return editing.end(end);
    }
    if line.out_head().is(end) {
        edit.put(Line::column, 0);
        if is_stopped(terminal) {
            mark(edit);
        }
    }
    editing.end(end);
    drop_output(terminal, end);
}
/// Throws away the typed keys that wait for room. As on Linux, what the terminal has taken stays for its program.
#[inline(always)]
pub fn drop_waiting(locked: Locked, terminal: &'static Terminal) {
    let editing = Editing::begin(locked, terminal);
    let end = terminal.ends().raw_head().load();
    editing.line().put(Line::raw_tail, end);
    editing.end(shown_end(terminal));
}
/// Nobody will type or look any more. What is finished can still be read.
///
/// It is one change with the rest of the hang-up, or whoever ends in between would leave a terminal that nobody ever hangs up. So
/// nothing is saved here. There is no need to: output may be looked at up to the same place as before.
#[inline(always)]
pub fn close(locked: Locked, terminal: &'static Terminal) {
    let editing = Editing::begin(locked, terminal);
    let edit = editing.line();
    edit.put(Line::literal, false);
    if is_stopped(terminal) {
        edit.put(Line::out_head, terminal.line().stop_at().get());
    }
    edit.put(Line::flow, Flow::Running);
    edit.put(Line::raw_tail, terminal.ends().raw_head().load());
    shorten(edit, 0);
}
