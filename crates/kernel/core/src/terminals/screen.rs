//! What a terminal shows: output as its settings change it, the echo of what is typed, and what takes that away again.
use abi::layout::{Flow, Master, input_flag, local_flag, output_flag, ring};
use core::arch::wasm32::{u8x16_bitmask, u8x16_ge, u8x16_lt, u8x16_splat, v128_or};
use ground::bytes::Bytes;
use ground::lock::Locked;
use ground::tables::terminals::{Edit, Line, Ring, Settings, Terminal};

pub mod ascii {
    pub const BEL: u8 = 0x07;
    pub const BS: u8 = 0x08;
    pub const TAB: u8 = 0x09;
    pub const LF: u8 = 0x0a;
    pub const CR: u8 = 0x0d;
    pub const SPACE: u8 = 0x20;
    pub const CARET: u8 = 0x5e;
    pub const DEL: u8 = 0x7f;
}
use ascii::{BS, CARET, CR, DEL, LF, SPACE, TAB};

const TAB_STOP: u32 = 8;
/// Turns a control character into the letter that stands for it, and DEL into `?`.
const CARET_BIT: u8 = 0x40;
/// A sign that takes one column goes away with three: back, over it, and back again.
const ERASED_COLUMN: u32 = 3;

// Questions about a terminal

#[inline(always)]
pub fn has(word: i32, flag: i32) -> bool {
    word & flag != 0
}
#[inline(always)]
pub fn is_stopped(terminal: &Terminal) -> bool {
    !terminal.line().flow().is(Flow::Running)
}
#[inline(always)]
pub fn is_muted(terminal: &Terminal) -> bool {
    let flow = terminal.line().flow();
    flow.is(Flow::Muted) || flow.is(Flow::HeldMuted)
}
/// How much room there is. Whoever looks at the output makes more at any moment.
#[inline(always)]
pub fn room(terminal: &Terminal) -> u32 {
    let head = terminal.line().out_head().get();
    ring::OUT.wrapping_sub(head.wrapping_sub(terminal.ends().out_tail().load()))
}
/// What of the room is kept for echo. A program that types may look late or never, and what it types shows all the same. The page
/// always looks, so its keys wait for room.
#[inline(always)]
fn kept_for_echo(terminal: &Terminal) -> u32 {
    if terminal.master().is(Master::Program) {
        ring::ECHO
    } else {
        0
    }
}
/// How much room there is for what a program prints.
#[inline(always)]
pub fn room_to_print(terminal: &Terminal) -> u32 {
    room(terminal).saturating_sub(kept_for_echo(terminal))
}
/// Output up to here can be read.
#[inline(always)]
pub fn shown_end(terminal: &Terminal) -> u32 {
    let line = terminal.line();
    if is_stopped(terminal) {
        line.stop_at().get()
    } else {
        line.out_head().get()
    }
}
/// Output that can be read now.
#[inline(always)]
pub fn visible(terminal: &Terminal) -> u32 {
    let ends = terminal.ends();
    let there = shown_end(terminal).wrapping_sub(ends.out_tail().load());
    // It is thrown away in two steps, so there can be less than nothing.
    if there > ring::OUT { 0 } else { there }
}
/// `poll` promises room for any byte.
#[inline(always)]
pub fn can_write(terminal: &Terminal) -> bool {
    const BOTH: i32 = output_flag::OPOST | output_flag::ONLCR;
    let least = if terminal.settings().output().get() & BOTH == BOTH {
        2
    } else {
        1
    };
    !is_stopped(terminal) && room_to_print(terminal) >= least
}

// One byte

/// The rest of a letter that has several bytes.
#[inline(always)]
pub fn is_continuation(settings: &Settings, byte: u8) -> bool {
    byte & 0xc0 == 0x80 && has(settings.input().get(), input_flag::IUTF8)
}
#[inline(always)]
fn is_control(byte: u8) -> bool {
    byte == DEL || byte < SPACE && byte != TAB && byte != LF
}
#[inline(always)]
fn tab_width(column: u32) -> u32 {
    TAB_STOP - column % TAB_STOP
}
/// Where output goes on, in the ring and on the screen.
#[derive(Clone, Copy)]
struct Cursor {
    head: u32,
    column: u32,
    origin: u32,
}
impl Cursor {
    #[inline(always)]
    fn of(line: &Line) -> Cursor {
        Cursor {
            head: line.out_head().get(),
            column: line.column().get(),
            origin: line.origin().get(),
        }
    }
    #[inline(always)]
    fn keep(self, line: Edit) {
        line.put(Line::out_head, self.head);
        line.put(Line::column, self.column);
        line.put(Line::origin, self.origin);
    }
    #[inline(always)]
    fn push(&mut self, output: Ring<{ ring::OUT }>, byte: u8) {
        output.put(self.head, byte);
        self.head = self.head.wrapping_add(1);
    }
    #[inline(always)]
    fn go_home(&mut self) {
        self.column = 0;
        self.origin = 0;
    }
    /// One byte of output through the settings. The caller has looked for room.
    #[inline(always)]
    fn emit(&mut self, output: Ring<{ ring::OUT }>, settings: &Settings, byte: u8) {
        let flags = settings.output().get();
        if !has(flags, output_flag::OPOST) {
            return self.push(output, byte);
        }
        match byte {
            LF if has(flags, output_flag::ONLCR) => {
                self.push(output, CR);
                self.push(output, LF);
                self.go_home();
            }
            LF => {
                self.push(output, LF);
                if has(flags, output_flag::ONLRET) {
                    self.column = 0;
                }
                self.origin = self.column;
            }
            CR if has(flags, output_flag::ONOCR) && self.column == 0 => {}
            CR => {
                let is_feed = has(flags, output_flag::OCRNL);
                self.push(output, if is_feed { LF } else { CR });
                if !is_feed || has(flags, output_flag::ONLRET) {
                    self.go_home();
                }
            }
            _ => {
                self.push(output, byte);
                self.column = match byte {
                    BS => self.column.saturating_sub(1),
                    TAB => self.column.wrapping_add(tab_width(self.column)),
                    _ if is_control(byte) || is_continuation(settings, byte) => self.column,
                    _ => self.column.wrapping_add(1),
                };
            }
        }
    }
}
/// How much room a byte of output takes in that column.
#[inline(always)]
pub fn output_length(flags: i32, byte: u8, column: u32) -> u32 {
    if !has(flags, output_flag::OPOST) {
        return 1;
    }
    match byte {
        LF if has(flags, output_flag::ONLCR) => 2,
        CR if has(flags, output_flag::ONOCR) && column == 0 => 0,
        _ => 1,
    }
}

// Echo

#[inline(never)]
pub fn emit(line: Edit, byte: u8) {
    let mut cursor = Cursor::of(line.line());
    cursor.emit(line.output(), line.settings(), byte);
    cursor.keep(line);
}
#[inline(always)]
fn as_caret(settings: &Settings, byte: u8, is_literal: bool) -> bool {
    has(settings.local().get(), local_flag::ECHOCTL) && (is_literal || is_control(byte))
}
#[inline(always)]
fn echo_length(settings: &Settings, byte: u8, is_caret: bool, column: u32) -> u32 {
    if is_caret {
        2
    } else {
        output_length(settings.output().get(), byte, column)
    }
}
/// Puts a byte behind the output as it is. The cursor stays where it is for the program.
#[inline(always)]
pub fn send(line: Edit, byte: u8) {
    let mut cursor = Cursor::of(line.line());
    cursor.push(line.output(), byte);
    cursor.keep(line);
}
/// Shows a typed byte, as it is or as `^` and a letter. The caller has looked for room.
#[inline(always)]
fn echo(line: Edit, byte: u8, is_caret: bool) {
    if !is_caret {
        return emit(line, byte);
    }
    let mut cursor = Cursor::of(line.line());
    cursor.push(line.output(), CARET);
    cursor.push(line.output(), byte ^ CARET_BIT);
    cursor.column = cursor.column.wrapping_add(2);
    cursor.keep(line);
}
/// The same if there is room for it and for `more` bytes behind it. With `is_literal` every control character shows as a letter.
#[inline(never)]
pub fn has_echoed(line: Edit, byte: u8, is_literal: bool, more: u32) -> bool {
    let settings = line.settings();
    let is_caret = as_caret(settings, byte, is_literal);
    let least = echo_length(settings, byte, is_caret, line.line().column().get());
    if room(&line) < least + more {
        return false;
    }
    echo(line, byte, is_caret);
    true
}

// Taking back what a typed line shows

#[inline(always)]
pub fn typed(line: &Line) -> u32 {
    line.edit_head().get().wrapping_sub(line.read_head().get())
}
#[inline(always)]
pub fn typed_byte(terminal: &Terminal, index: u32) -> u8 {
    let first = terminal.line().read_head().get();
    terminal.input().byte(first.wrapping_add(index))
}
/// Takes what was typed from `start` on off the screen. False when there is no room for that.
#[inline(always)]
pub fn has_shown_erased(line: Edit, start: u32) -> bool {
    let end = typed(line.line());
    if !erased_fits(&line, start, end) {
        return false;
    }
    for index in (start..end).rev() {
        let count = erased_length(&line, index);
        if typed_byte(&line, index) == TAB {
            back_over(line, count);
            continue;
        }
        for _ in 0..count / ERASED_COLUMN {
            emit(line, BS);
            emit(line, SPACE);
            emit(line, BS);
        }
    }
    true
}
#[inline(always)]
fn erased_fits(terminal: &Terminal, start: u32, end: u32) -> bool {
    let room = room(terminal);
    if room >= (end - start) * TAB_STOP {
        return true;
    }
    let mut needed = 0;
    for index in (start..end).rev() {
        needed += erased_length(terminal, index);
        if needed > room {
            return false;
        }
    }
    true
}
#[inline(always)]
fn back_over(line: Edit, columns: u32) {
    let mut cursor = Cursor::of(line.line());
    for _ in 0..columns {
        cursor.push(line.output(), BS);
    }
    cursor.column = cursor.column.saturating_sub(columns);
    cursor.keep(line);
}
#[inline(never)]
fn erased_length(terminal: &Terminal, index: u32) -> u32 {
    let byte = typed_byte(terminal, index);
    if byte != TAB {
        return columns_of(terminal.settings(), byte) * ERASED_COLUMN;
    }
    // A tab before this one has set the column. Only the first one depends on where the line began.
    let mut columns = 0;
    for before in (0..index).rev() {
        let byte = typed_byte(terminal, before);
        if byte == TAB {
            return tab_width(columns);
        }
        columns += columns_of(terminal.settings(), byte);
    }
    tab_width(terminal.line().origin().get().wrapping_add(columns))
}
#[inline(always)]
fn columns_of(settings: &Settings, byte: u8) -> u32 {
    if byte == LF || is_control(byte) {
        let shows = has(settings.local().get(), local_flag::ECHOCTL);
        return if shows { 2 } else { 0 };
    }
    if is_continuation(settings, byte) {
        0
    } else {
        1
    }
}

// What a program prints

/// Puts the bytes of `from` behind what is there. Answers how many found room.
#[inline(never)]
pub fn print(locked: Locked, terminal: &Terminal, from: &Bytes) -> u32 {
    if is_stopped(terminal) {
        return 0;
    }
    let (settings, line, output) = (terminal.settings(), terminal.line(), terminal.output());
    let flags = settings.output().get();
    let is_plain = !has(flags, output_flag::OPOST);
    let kept = kept_for_echo(terminal);
    let mut cursor = Cursor::of(line);
    let mut done = 0;
    while done < from.len() {
        // Asked each time, because the page makes room meanwhile.
        let used = cursor.head.wrapping_sub(terminal.ends().out_tail().load());
        let room = ring::OUT.wrapping_sub(used).saturating_sub(kept);
        let run = if is_plain {
            from.len() - done
        } else {
            printable(from, done)
        };
        if run == 0 {
            let byte = from.byte(done);
            if room < output_length(flags, byte, cursor.column) {
                break;
            }
            cursor.emit(output, settings, byte);
            done += 1;
            continue;
        }
        let count = run.min(room);
        let (first, rest) = output.parts(cursor.head, count);
        first.take(from.part(done, first.len()));
        rest.take(from.part(done + first.len(), rest.len()));
        cursor.head = cursor.head.wrapping_add(count);
        if !is_plain {
            cursor.column = cursor.column.wrapping_add(count);
        }
        done += count;
        if count < run {
            break;
        }
    }
    let mut notes = locked.notes();
    let head = notes.note(line.out_head());
    let column = notes.note(line.column());
    let origin = notes.note(line.origin());
    let marked = notes.mark();
    marked.put(head, cursor.head);
    marked.put(column, cursor.column);
    marked.put(origin, cursor.origin);
    terminal.save(locked, cursor.head);
    done
}
/// How many bytes from `from` on take one column each and stay as they are.
#[inline(always)]
fn printable(bytes: &Bytes, from: u32) -> u32 {
    let mut end = from;
    while end < bytes.len() {
        let some = bytes.vector(end);
        let others = v128_or(
            u8x16_lt(some, u8x16_splat(SPACE)),
            u8x16_ge(some, u8x16_splat(DEL)),
        );
        let others = u8x16_bitmask(others) as u32;
        if others != 0 {
            end += others.trailing_zeros();
            break;
        }
        end += 16;
    }
    end.min(bytes.len()) - from
}
