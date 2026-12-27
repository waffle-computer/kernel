//! Terminals: what `ioctl` reads and writes, the state of the line that is being typed, and the rings with the bytes.
//!
//! Two words of a row also change without the lock: the page moves `raw_head` when it types, and `out_tail` when it looks at what
//! was printed. Everything else changes under it.
use super::files::WaitList;
use super::processes::{Pid, Uid};
use super::store::Mode;
use crate::abi::layout::{
    Flow, Master, kernel, new_termios, pty, ring, terminal, terminal_call as call, terminal_line,
    termios,
};
use crate::abi::stored::Stored;
use crate::bytes::Bytes;
use crate::ids::{BlockId, PipeId, Slot, TerminalId};
use crate::lock::Locked;
use crate::rows::{piece, row, row_at};
use crate::tables::global;
use crate::word::{OrZero, Word};
use core::marker::PhantomData;
use core::ops::Deref;

const WORD: u32 = 4;

row! {
    Terminal at terminal, terminal::WORDS, aligned 4 {
        is_used: Word<bool> = STATE;
        /// Of the simple kind: the pipe with what was typed.
        input_pipe: Word<PipeId> = INPUT;
        /// The group that may read, or 0.
        foreground: Word<Pid> = FOREGROUND;
        /// The session that it controls, or 0.
        session: Word<Pid> = SESSION;
        settings: Settings = TERMIOS;
        line: Line = RULES;
        ends: Ends = RULES;
        /// Where its rings are.
        block: Word<BlockId> = BLOCK;
        /// Who types and looks.
        master: Word<Master> = MASTER;
        /// How many open files name it, and whether one ever did.
        slaves: Word<u32> = SLAVES;
        had_slave: Word<bool> = HAD_SLAVE;
        /// `/dev/ptmx` hands it out locked.
        is_locked: Word<bool> = LOCKED;
        /// Its size, in letters and in pixels.
        rows: Word<u32> = ROWS;
        columns: Word<u32> = COLUMNS;
        width: Word<u32> = WIDTH_PIXELS;
        height: Word<u32> = HEIGHT_PIXELS;
        /// The least room that a waiting writer needs, or 0. The page looks at it after it has made room.
        wanted: Word<u32> = WANTED;
        /// What the page asks for: a size, as rows and columns plus one, or an end.
        asked_size: Word<u32> = ASKED_SIZE;
        asked_end: Word<bool> = ASKED_END;
        /// Who waits for input, for room to print, and on the other side.
        read_wait: WaitList = READ_WAIT;
        room_wait: WaitList = ROOM_WAIT;
        master_wait: WaitList = MASTER_WAIT;
        owner: Word<Uid> = OWNER;
        /// The thread whose `write` has begun and isn't through. Others wait, or a short text would land in the middle of a long
        /// one. Linux has a lock for that, `tty->atomic_write_lock`.
        writer: Word<OrZero<Slot>> = WRITER;
        /// Nobody will ever type, because a program's starter collects what is printed here. Reads find the end of the input, whatever
        /// the settings are.
        input_over: Word<bool> = INPUT_OVER;
        /// The thread whose `read` has waited longest. Others get nothing until that is over, whoever wakes first. On Linux a `read`
        /// has `atomic_read_lock` for that.
        reader: Word<OrZero<Slot>> = READER;
        /// The core in TypeScript, which makes some terminals before this one can, leaves it empty.
        mode: Word<Mode> = MODE;
    }
}
impl TerminalId {
    /// Nothing when there can be none with this number.
    #[inline(always)]
    pub fn from_number(number: i32) -> Option<TerminalId> {
        if (number as u32) < TerminalId::MOST {
            Some(TerminalId::at(number as u32))
        } else {
            None
        }
    }
    #[inline(always)]
    pub fn row(self) -> &'static Terminal {
        // SAFETY: every memory has `MAX_TERMINALS` rows there, and the number of a terminal is below that.
        unsafe { row_at(kernel::TERMINAL_BASE as u32 * WORD, self.index()) }
    }
    #[inline(always)]
    fn bit(self) -> u32 {
        const { assert!(TerminalId::MOST <= u32::BITS) };
        1u32.wrapping_shl(self.index())
    }
    /// Whoever has the lock next looks at this terminal once more. No undo takes that back, and it does no harm.
    #[inline(always)]
    pub fn note(self, _: Locked) {
        global::notes().set_bits(self.bit());
    }
    /// The same for the page, which has done something here without the lock.
    #[inline(always)]
    pub fn note_without_lock(self) {
        global::notes().set_bits(self.bit());
    }
    /// The page has something to draw. Answers whether that is news.
    #[inline(always)]
    pub fn show(self, _: Locked) -> bool {
        !global::screens().has_set_bits(self.bit())
    }
}
/// The terminals that somebody has left a note about. They are forgotten, so whoever asks looks after each.
#[inline(always)]
pub fn noted(_: Locked) -> Noted {
    Noted(global::notes().take_bits())
}
#[derive(Clone, Copy)]
pub struct Noted(u32);
impl Noted {
    #[inline(always)]
    pub fn has(self, terminal: TerminalId) -> bool {
        self.0 & terminal.bit() != 0
    }
}
impl Terminal {
    /// Everything but the first word, which says whether anybody has it.
    #[inline(always)]
    pub(crate) fn all_but_used(&self) -> &Bytes {
        piece(self, WORD, terminal::WORDS - WORD)
    }
}

row! {
    /// `struct termios` of the C library.
    Settings at termios, termios::WORDS, aligned 4 {
        /// Of the bits in `layout::input_flag`, `output_flag` and `local_flag`.
        input: Word<i32> = IFLAG;
        output: Word<i32> = OFLAG;
        local: Word<i32> = LFLAG;
        words: [Word<i32>; Settings::WORDS as usize] = IFLAG;
    }
}
impl Settings {
    const WORDS: u32 = termios::WORDS / WORD;
    /// The byte that has a meaning of its own, by the numbers in `layout::control_character`.
    #[inline(always)]
    pub fn key(&self, which: i32) -> u8 {
        const FIRST: u32 = pty::CC_BYTE as u32;
        piece(self, FIRST, termios::ISPEED - FIRST).byte(which as u32)
    }
    /// What a new terminal has.
    #[inline(always)]
    pub fn at_first(index: u32) -> i32 {
        macro_rules! words {
            ($($index:literal $WORD:ident)+) => { match index { $($index => new_termios::$WORD,)+ _ => 0 } };
        }
        words! {
            0 WORD_0 1 WORD_1 2 WORD_2 3 WORD_3 4 WORD_4 5 WORD_5 6 WORD_6 7 WORD_7
            8 WORD_8 9 WORD_9 10 WORD_10 11 WORD_11 12 WORD_12 13 WORD_13 14 WORD_14
        }
    }
}

const LINE_WORDS: u32 = terminal_line::STATE_WORDS / WORD;
row! {
    /// The line that is being typed, and how the screen stands. Positions count every byte that ever went through a ring, and go
    /// around.
    Line at terminal_line, terminal_line::STATE_WORDS, aligned 4 {
        /// Typed bytes up to here have been looked at.
        raw_tail: Word<u32> = RAW_TAIL;
        out_head: Word<u32> = OUT_HEAD;
        /// Finished input is between these two, and the line that is being typed after it.
        read_tail: Word<u32> = READ_TAIL;
        read_head: Word<u32> = READ_HEAD;
        edit_head: Word<u32> = EDIT_HEAD;
        /// Which places say where a finished line ends. An empty one is an end of file. Only used in line mode.
        line_tail: Word<u32> = LINE_TAIL;
        line_head: Word<u32> = LINE_HEAD;
        /// The cursor's column, and where the typed line began.
        column: Word<u32> = COLUMN;
        origin: Word<u32> = ORIGIN;
        flow: Word<Flow> = FLOW;
        /// What can be seen ends here while the output is stopped.
        stop_at: Word<u32> = STOP_AT;
        /// Echo after this mark can still be taken back by a signal key.
        mark_at: Word<u32> = MARK_AT;
        mark_column: Word<u32> = MARK_COLUMN;
        mark_origin: Word<u32> = MARK_ORIGIN;
        /// The next key is taken as it is.
        literal: Word<bool> = LITERAL;
        /// Counts arrivals of input.
        arrived: Word<u32> = ARRIVED;
        words: [Word<i32>; LINE_WORDS as usize] = RAW_TAIL;
    }
}
row! {
    /// What also changes or is read without the lock.
    Ends at terminal_line, terminal_line::WORDS, aligned 4 {
        /// Up to here somebody has typed.
        raw_head: Word<u32> = RAW_HEAD;
        /// Up to here somebody has looked.
        out_tail: Word<u32> = OUT_TAIL;
        /// Output up to here may be read. It follows from the line, and is written after each of its changes.
        shown: Word<u32> = SHOWN;
        /// Typed bytes up to here are taken for good, so the page may type over them. It is `raw_tail` after each change that counts.
        taken: Word<u32> = TAKEN;
    }
}

// The rings

/// Some bytes in a circle.
#[derive(Clone, Copy)]
// Safety invariant: `BYTES` bytes from `at` on are in one block.
pub struct Ring<const BYTES: u32> {
    at: u32,
}
impl<const BYTES: u32> Ring<BYTES> {
    /// The one that begins at `from` in a block.
    #[inline(always)]
    fn of(block: BlockId, from: u32) -> Ring<BYTES> {
        const { assert!(BYTES.is_power_of_two()) };
        Ring {
            at: block.bytes().part(from, BYTES).place(),
        }
    }
    #[inline(always)]
    fn bytes(self) -> &'static Bytes {
        // SAFETY: all of them are in one block, and the areas of the Workers follow behind the last.
        unsafe { Bytes::at(self.at, BYTES) }
    }
    #[inline(always)]
    pub fn byte(self, position: u32) -> u8 {
        self.bytes().byte(position & (BYTES - 1))
    }
    #[inline(always)]
    pub fn put(self, position: u32, value: u8) {
        self.bytes().put_byte(position & (BYTES - 1), value);
    }
    /// `count` bytes from a position on, and those of them that are around the end.
    #[inline(always)]
    pub fn parts(self, position: u32, count: u32) -> (&'static Bytes, &'static Bytes) {
        let from = position & (BYTES - 1);
        let first = count.min(BYTES - from);
        (
            self.bytes().part(from, first),
            self.bytes().part(0, count - first),
        )
    }
}
/// Where finished lines end.
#[derive(Clone, Copy)]
pub struct LineEnds(Ring<ENDS_BYTES>);
impl LineEnds {
    #[inline(always)]
    pub fn at(self, line: u32) -> u32 {
        self.0.bytes().word((line & (ring::LINES - 1)) * WORD)
    }
    #[inline(always)]
    pub fn put(self, line: u32, end: u32) {
        self.0
            .bytes()
            .put_word((line & (ring::LINES - 1)) * WORD, end);
    }
}
// All of them are in the block of the terminal, one after the other.
const ENDS_BYTES: u32 = ring::LINES * WORD;
const RAW_AT: u32 = ENDS_BYTES;
const READ_AT: u32 = RAW_AT + ring::RAW;
const OUT_AT: u32 = READ_AT + ring::READ;
const _: () = assert!(OUT_AT + ring::OUT <= BlockId::BYTES);
const _: () = assert!(ring::READABLE + ring::LINE <= ring::READ);
impl Terminal {
    #[inline(always)]
    pub fn line_ends(&self) -> LineEnds {
        LineEnds(Ring::of(self.block().get(), 0))
    }
    /// Typed bytes as they came.
    #[inline(always)]
    pub fn raw(&self) -> Ring<{ ring::RAW }> {
        Ring::of(self.block().get(), RAW_AT)
    }
    /// What programs get to read.
    #[inline(always)]
    pub fn input(&self) -> Ring<{ ring::READ }> {
        Ring::of(self.block().get(), READ_AT)
    }
    /// What the other side gets to see.
    #[inline(always)]
    pub fn output(&self) -> Ring<{ ring::OUT }> {
        Ring::of(self.block().get(), OUT_AT)
    }
}

// Changing the line

/// All words of a line are written down, so they may change as often as it takes, up to the next [`Editing::save`]. One key can
/// change some of them thousands of times, and each of those on the list would be more than that holds.
pub struct Editing<'held> {
    locked: Locked<'held>,
    terminal: &'static Terminal,
}
impl<'held> Editing<'held> {
    #[inline(always)]
    pub fn begin(locked: Locked<'held>, terminal: &'static Terminal) -> Editing<'held> {
        let editing = Editing { locked, terminal };
        editing.write_down();
        editing
    }
    #[inline(always)]
    fn write_down(&self) {
        let mut notes = self.locked.notes();
        for word in self.terminal.line().words() {
            notes.note(word);
        }
        notes.mark_alone();
    }
    /// The line, to be changed.
    #[inline(always)]
    pub fn line(&self) -> Edit<'_> {
        Edit {
            terminal: self.terminal,
            written: PhantomData,
        }
    }
    #[inline(always)]
    pub fn terminal(&self) -> &'static Terminal {
        self.terminal
    }
    /// What was done so far counts, all of it at once, and output up to `shown` may be read.
    #[inline(always)]
    pub fn save(&mut self, shown: u32) {
        self.terminal.save(self.locked, shown);
        self.write_down();
    }
    /// The same, and the line stays as it is.
    #[inline(always)]
    pub fn end(self, shown: u32) {
        self.terminal.save(self.locked, shown);
    }
}
impl Terminal {
    /// All that was changed so far counts. Output up to `shown` may be read, and the keys that were taken may be typed over. Not
    /// before that: whoever does it needs no lock, and no undo reaches what they have read or typed.
    #[inline(always)]
    pub fn save(&self, locked: Locked, shown: u32) {
        locked.savepoint();
        let ends = self.ends();
        let taken = self.line().raw_tail().get();
        for (word, end) in [(ends.shown(), shown), (ends.taken(), taken)] {
            if !word.is(end) {
                word.store(end);
            }
        }
    }
}
/// A line whose words may change.
#[derive(Clone, Copy)]
pub struct Edit<'editing> {
    terminal: &'static Terminal,
    written: PhantomData<&'editing ()>,
}
impl Edit<'_> {
    #[inline(always)]
    pub fn put<T: Stored>(
        self,
        of: impl FnOnce(&'static Line) -> &'static Word<T>,
        value: T::Written,
    ) {
        of(self.terminal.line()).put(value);
    }
}
impl Deref for Edit<'_> {
    type Target = Terminal;
    #[inline(always)]
    fn deref(&self) -> &Terminal {
        self.terminal
    }
}

/// How far the `read` or `write` of a thread at a terminal has come. It is over with the call, and a handler that runs meanwhile
/// begins with nothing. In the bits of `layout::terminal_call`.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum AtTerminal {
    Nothing,
    /// It is the one who writes there, or waits for its turn.
    Writes,
    /// It waits for input.
    Reads(Needs),
}
/// What a `read` has begun with. As on Linux, it keeps that until it is over, whatever new settings say, and whoever comes into the
/// foreground meanwhile.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Needs {
    /// It is over with so many more bytes. With 0 it is over with a line, or with whatever there is.
    pub least: u8,
    /// Once it has some bytes it waits so long for the next one, in tenths of a second, or without end for 0.
    pub tenths: u8,
}
impl Stored for AtTerminal {
    type Bits = i32;
    type Read = AtTerminal;
    type Written = AtTerminal;
    #[inline(always)]
    fn read(bits: i32) -> AtTerminal {
        let bits = bits as u32;
        match bits & call::KIND {
            call::NO_CALL => AtTerminal::Nothing,
            call::WRITES => AtTerminal::Writes,
            _ => AtTerminal::Reads(Needs {
                least: (bits >> call::LEAST_SHIFT) as u8,
                tenths: (bits >> call::TENTHS_SHIFT) as u8,
            }),
        }
    }
    #[inline(always)]
    fn bits(at: AtTerminal) -> i32 {
        let bits = match at {
            AtTerminal::Nothing => call::NO_CALL,
            AtTerminal::Writes => call::WRITES,
            AtTerminal::Reads(Needs { least, tenths }) => {
                let least = (least as u32) << call::LEAST_SHIFT;
                call::READS | least | (tenths as u32) << call::TENTHS_SHIFT
            }
        };
        bits as i32
    }
}
