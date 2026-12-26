//! What `poll` and `epoll` ask an open file, and what they hear.
use crate::Small;
use crate::layout::{access, ready, wire};

/// What somebody wants to do with an open file, or to hear about it.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct Want(i32);
impl Want {
    /// Only errors, which everybody hears of.
    pub const NOTHING: Want = Want(0);
    /// There is something to read, or nothing will ever come again.
    pub const READ: Want = Want(access::READ);
    pub const WRITE: Want = Want(access::WRITE);
    /// The other side will send nothing any more.
    pub const END: Want = Want(wire::WANT_END);
    #[inline(always)]
    pub const fn from_bits(bits: i32) -> Want {
        Want(bits)
    }
    #[inline(always)]
    pub const fn and(self, other: Want) -> Want {
        Want(self.0 | other.0)
    }
    #[inline(always)]
    pub const fn reads(self) -> bool {
        self.0 & access::READ != 0
    }
    #[inline(always)]
    pub const fn writes(self) -> bool {
        self.0 & access::WRITE != 0
    }
    #[inline(always)]
    pub const fn ends(self) -> bool {
        self.0 & wire::WANT_END != 0
    }
}

/// What an open file is ready for, in the bits that programs know from `poll`.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct Ready(i32);
impl Ready {
    pub const NOTHING: Ready = Ready(0);
    pub const READ: Ready = Ready(ready::IN);
    pub const WRITE: Ready = Ready(ready::OUT);
    /// Nobody reads any more what is written.
    pub const ERROR: Ready = Ready(ready::ERR);
    /// Nobody writes any more.
    pub const HANGUP: Ready = Ready(ready::HUP);
    /// The other side will send nothing any more.
    pub const END: Ready = Ready(ready::END);
    /// There is no such file.
    pub const INVALID: Ready = Ready(ready::INVALID);
    #[inline(always)]
    pub const fn from_bits(bits: i32) -> Ready {
        Ready(bits)
    }
    #[inline(always)]
    pub const fn bits(self) -> i32 {
        self.0
    }
    /// This, if it is so.
    #[inline(always)]
    pub const fn only_if(self, is_so: bool) -> Ready {
        if is_so { self } else { Ready::NOTHING }
    }
    #[inline(always)]
    pub const fn and(self, other: Ready) -> Ready {
        Ready(self.0 | other.0)
    }
    #[inline(always)]
    pub const fn within(self, other: Ready) -> Ready {
        Ready(self.0 & other.0)
    }
    #[inline(always)]
    pub const fn is_any(self) -> bool {
        self.0 != 0
    }
}
impl Small for Ready {
    #[inline(always)]
    fn small(self) -> u32 {
        self.0 as u32
    }
}

/// One of the things that a `poll` asks about, as it lies on the stage. The kernel puts the answer into it. The lower half is the
/// descriptor. Above it are what is wanted, a note for whoever asks, and the answer.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub struct Question(pub u64);
impl Question {
    pub const BYTES: u32 = size_of::<Question>() as u32;
    const WANT: u32 = 32;
    const NOTE: u32 = 40;
    const ANSWER: u32 = 48;
    /// In place of what is wanted, for something that is not about an open file.
    const NO_FILE: u8 = 1 << 7;
    #[inline(always)]
    pub const fn of_file(fd: u32, want: Want, note: u8) -> Question {
        Question(fd as u64 | (want.0 as u64) << Question::WANT | (note as u64) << Question::NOTE)
    }
    /// The kernel leaves it alone.
    #[inline(always)]
    pub const fn of_nothing(note: u8) -> Question {
        Question((Question::NO_FILE as u64) << Question::WANT | (note as u64) << Question::NOTE)
    }
    /// Nobody knows what this asks. The kernel leaves it alone too, because it has its answer.
    #[inline(always)]
    pub const fn of_unknown(note: u8) -> Question {
        Question::of_nothing(note).with_answer(Ready::INVALID)
    }
    #[inline(always)]
    pub const fn is_unknown(self) -> bool {
        !self.is_of_file() && self.answer().is_any()
    }
    #[inline(always)]
    pub const fn is_of_file(self) -> bool {
        (self.0 >> Question::WANT) as u8 & Question::NO_FILE == 0
    }
    #[inline(always)]
    pub const fn fd(self) -> i32 {
        self.0 as i32
    }
    #[inline(always)]
    pub const fn want(self) -> Want {
        Want((self.0 >> Question::WANT) as u8 as i32)
    }
    #[inline(always)]
    pub const fn note(self) -> u8 {
        (self.0 >> Question::NOTE) as u8
    }
    #[inline(always)]
    pub const fn with_answer(self, ready: Ready) -> Question {
        let asked = self.0 & ((1 << Question::ANSWER) - 1);
        Question(asked | (ready.0 as u16 as u64) << Question::ANSWER)
    }
    #[inline(always)]
    pub const fn answer(self) -> Ready {
        Ready((self.0 >> Question::ANSWER) as i32)
    }
}
// Every answer has room there, and no want is the mark.
const _: () = assert!(ready::END < 1 << 16 && (wire::WANT_END << 1) <= Question::NO_FILE as i32);
