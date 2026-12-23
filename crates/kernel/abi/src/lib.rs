//! What the kernel's module, the module beside each program and the TypeScript around them say to each other: the numbers in
//! [`layout`], which are made from TypeScript, and what a call answers.
#![no_std]

#[allow(dead_code)]
pub mod layout;
use layout::answer;

/// What a call answers, in one register: its result from 0 on, a negative errno, or one of the four below, which say that the
/// call is not over. Nothing has changed then, so it can be made again as it was.
///
/// It is a number and no enum with fields, because the compiler returns those through a stack in memory.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct Answer(pub i32);
impl Answer {
    pub const DONE: Answer = Answer(answer::DONE);
    /// The caller has to wait until its wake word is no longer the one that comes with this. It is on the list of whoever will
    /// change that word.
    pub const NOT_YET: Answer = Answer(answer::NOT_YET);
    /// The same, and the disk Worker is what it waits for.
    pub const FROM_DISK: Answer = Answer(answer::FROM_DISK);
    /// Somebody else has the lock for longer than it takes to look a few times, or this Worker has a change open that a trap cut
    /// short, or it was told to stop. JavaScript waits, repairs or leaves, and then the call is made again.
    pub const BUSY: Answer = Answer(answer::BUSY);
    /// This call is not made in Rust, or not for this case. It exists as long as the TypeScript core stands beside this one.
    pub const NOT_HERE: Answer = Answer(answer::NOT_HERE);

    #[inline(always)]
    pub const fn error(errno: i32) -> Answer {
        Answer(-errno)
    }
    #[inline(always)]
    pub const fn is_negative(self) -> bool {
        self.0 < 0
    }
}

/// An answer and a number that comes with it: how many bytes, or the wake word to wait for. They are apart, so that no number,
/// however large, can look like an error.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct Reply(pub u64);
impl Reply {
    #[inline(always)]
    pub const fn with(answer: Answer, value: u32) -> Reply {
        Reply((answer.0 as u32 as u64) << 32 | value as u64)
    }
    #[inline(always)]
    pub const fn count(count: u32) -> Reply {
        Reply::with(Answer::DONE, count)
    }
    #[inline(always)]
    pub const fn only(answer: Answer) -> Reply {
        Reply::with(answer, 0)
    }
    #[inline(always)]
    pub const fn error(errno: i32) -> Reply {
        Reply::only(Answer::error(errno))
    }
    #[inline(always)]
    pub const fn answer(self) -> Answer {
        Answer((self.0 >> 32) as i32)
    }
    #[inline(always)]
    pub const fn value(self) -> u32 {
        self.0 as u32
    }
}

/// Bytes cross between two modules in registers, so many at a time.
pub const REGISTERS: u32 = 64;
