//! What the kernel's module, the module beside each program and the TypeScript around them say to each other: the numbers in
//! [`layout`], which are made from TypeScript, and what a call answers.
//!
//! Inside a module a call gives a `Result`. [`Answer`] and [`Reply`] are what becomes of it between two modules.
#![no_std]

pub mod allocation;
pub mod child;
pub mod fdstat;
#[allow(dead_code)]
pub mod layout;
pub mod locks;
pub mod mappings;
pub mod questions;
pub mod stored;
pub mod times;
use layout::{Errno, answer, open, open_has};

/// One of several states or kinds, which has a number between the modules and in the tables.
pub trait Numbered: Copy + 'static {
    /// Nothing for a number that no state has. A word of the tables can say anything.
    fn from_number(number: i32) -> Option<Self>;
    fn number(self) -> i32;
}
/// The numbers of an enum, one bit each, when all of them are small. A `match` with one arm for each becomes a jump with as many
/// targets wherever a number is read, because the compiler may not make a table of data here.
#[derive(Clone, Copy)]
struct Known(u128);
impl Known {
    const fn of(numbers: &[i32]) -> Option<Known> {
        let mut bits = 0u128;
        let mut left = numbers;
        while let [number, rest @ ..] = left {
            if *number < 0 || *number >= u128::BITS as i32 {
                return None;
            }
            bits |= 1 << *number;
            left = rest;
        }
        Some(Known(bits))
    }
    #[inline(always)]
    const fn has(self, number: i32) -> bool {
        let number = number as u32;
        let is_first_ones = self.0 & self.0.wrapping_add(1) == 0;
        if is_first_ones {
            return number < self.0.trailing_ones();
        }
        // In halves, because a shift of all of it by a number that isn't known would need a stack.
        let half = if number < u64::BITS {
            self.0 as u64
        } else {
            (self.0 >> u64::BITS) as u64
        };
        number < u128::BITS && half >> (number % u64::BITS) & 1 != 0
    }
}
const _: () = {
    let (Some(few), Some(first)) = (Known::of(&[1, 63, 64, 127]), Known::of(&[0, 1, 2])) else {
        panic!()
    };
    assert!(few.has(1) && few.has(63) && few.has(64) && few.has(127));
    assert!(!few.has(-1) && !few.has(0) && !few.has(65) && !few.has(128) && !few.has(i32::MIN));
    assert!(first.has(0) && first.has(2) && !first.has(3) && !first.has(-1));
    assert!(Known::of(&[1, 128]).is_none() && Known::of(&[-1]).is_none());
};
/// Makes an enum of the names and numbers in [`layout`].
macro_rules! numbered {
    ($Name:ident $($Variant:ident = $number:literal,)+) => {
        #[derive(Clone, Copy, PartialEq, Eq)]
        #[repr(i32)]
        pub enum $Name { $($Variant = $number,)+ }
        impl $crate::Numbered for $Name {
            #[inline(always)]
            fn from_number(number: i32) -> Option<$Name> {
                const KNOWN: Option<$crate::Known> = $crate::Known::of(&[$($number),+]);
                let Some(known) = KNOWN else {
                    return match number {
                        $($number => Some($Name::$Variant),)+
                        _ => None,
                    };
                };
                if !known.has(number) {
                    return None;
                }
                // SAFETY: `known` has exactly the numbers of the variants, and the type is an `i32` that is one of them.
                Some(unsafe { core::mem::transmute::<i32, $Name>(number) })
            }
            #[inline(always)]
            fn number(self) -> i32 {
                self as i32
            }
        }
    };
}
use numbered;

/// `O_CREAT` with `O_DIRECTORY`. No open makes a directory, so it says `EINVAL` before it looks at the path, as on Linux. With
/// `O_PATH` nothing is made at all.
#[inline(always)]
pub const fn makes_directory(flags: i32) -> bool {
    const BOTH: i32 = open::CREAT | open::DIRECTORY;
    flags & (BOTH | open::PATH) == BOTH
}
/// Why a call ends without its result. With an [`Errno`] this is one register: the others are numbers that no errno has.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum RefusalOf<E> {
    /// The program is told so.
    Errno(E),
    /// The page may bring a name that is missing. The call has changed nothing. Whoever made it asks the page, waits, and makes it
    /// again.
    FromPage,
    /// The call is about a file in a folder of the computer, and whoever has mounted that makes it. For a path, the Worker's area says
    /// where it goes on.
    Outside,
    /// This call is not made in Rust, or not for this case. It exists as long as the TypeScript core stands beside this one.
    NotHere,
    /// Somebody else has the lock for longer than it takes to look a few times, or this Worker has a change open that a trap cut
    /// short, or it was told to stop. JavaScript waits, repairs or leaves, and then the call is made again.
    Busy,
    /// The disk Worker has to bring something first: names, pages or room. The Worker's area says what, and the call is made again
    /// when that is there.
    Needs,
}
pub type Refusal = RefusalOf<Errno>;
impl From<Errno> for Refusal {
    #[inline(always)]
    fn from(errno: Errno) -> Refusal {
        Refusal::Errno(errno)
    }
}
impl Refusal {
    #[inline(always)]
    const fn number(self) -> i32 {
        match self {
            Refusal::Errno(errno) => -(errno as i32),
            Refusal::FromPage => answer::FROM_PAGE,
            Refusal::Outside => answer::OUTSIDE,
            Refusal::NotHere => answer::NOT_HERE,
            Refusal::Busy => answer::BUSY,
            Refusal::Needs => answer::NEEDS,
        }
    }
}
/// What a wake word said when somebody began to wait. They may go on once it says something else.
///
/// Nobody makes one but `waits` in `core`: a word that is read at any other moment misses whoever wakes the caller before that.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct Seen(u32);
impl Seen {
    /// Only for the wake word of the caller, at the moment when it begins to wait. `clippy.toml` has this on its list.
    #[inline(always)]
    pub const fn at_the_start_of_a_wait(word: u32) -> Seen {
        Seen(word)
    }
    /// What the word said when it has changed since. To wait with this is over at once.
    #[inline(always)]
    pub const fn over(self) -> Seen {
        Seen(self.0.wrapping_sub(1))
    }
}

/// Why a step of a call that can wait has no result, or none yet.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum StopOf<E> {
    Refused(RefusalOf<E>),
    /// The caller is on the list of whoever will change its wake word. Otherwise nothing has changed, so the step can be made again
    /// as it was.
    NotYet(Seen),
    /// The same, and the disk Worker is what it waits for.
    FromDisk(Seen),
    /// The same, but it has asked for that before. Every answer of the disk Worker wakes all who wait for one.
    StillAsked(Seen),
    /// As `NotYet`, but nobody changes the wake word when the moment comes that the caller's Worker has in its area. The step is made
    /// again then too, and that is all: the time of the call itself isn't over.
    LookAt(Seen),
    /// As `NotYet`, for a call with a [`Limit`](times::Limit), whose time is in the area. A handler with `SA_RESTART` lets it go on.
    Limited(Seen),
    /// The same, but every handler ends it.
    LimitedOnce(Seen),
}
pub type Stop = StopOf<Errno>;
impl From<Refusal> for Stop {
    #[inline(always)]
    fn from(refusal: Refusal) -> Stop {
        Stop::Refused(refusal)
    }
}
impl From<Errno> for Stop {
    #[inline(always)]
    fn from(errno: Errno) -> Stop {
        Stop::Refused(Refusal::Errno(errno))
    }
}

/// What a call says to another module, in one register: its result from 0 on, a negative errno, or one of the numbers in
/// `layout::answer`, which say that the call is not over.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
#[must_use]
pub struct Answer(i32);
impl Answer {
    pub const DONE: Answer = Answer(answer::DONE);
    #[inline(always)]
    pub const fn from_number(number: i32) -> Answer {
        Answer(number)
    }
    #[inline(always)]
    pub const fn number(self) -> i32 {
        self.0
    }
    /// As whoever made the call takes it. A call that can wait says so in a [`Reply`].
    #[inline(always)]
    pub const fn result(self) -> Result<u32, RefusalOf<Failure>> {
        match self.0 {
            0.. => Ok(self.0 as u32),
            answer::BUSY => Err(RefusalOf::Busy),
            answer::FROM_PAGE => Err(RefusalOf::FromPage),
            answer::NEEDS => Err(RefusalOf::Needs),
            answer::OUTSIDE => Err(RefusalOf::Outside),
            answer::NOT_HERE => Err(RefusalOf::NotHere),
            _ => Err(RefusalOf::Errno(Failure(self.0.wrapping_neg()))),
        }
    }
}
impl From<Refusal> for Answer {
    #[inline(always)]
    fn from(refusal: Refusal) -> Answer {
        Answer(refusal.number())
    }
}
impl<T: Small> From<Result<T, Refusal>> for Answer {
    #[inline(always)]
    fn from(result: Result<T, Refusal>) -> Answer {
        result.map_or_else(Answer::from, |value| Answer(value.small() as i32))
    }
}
/// `mknod` finds this in the mode when it is to make a FIFO and not a directory. No permission has this bit.
pub const MAKE_FIFO: u32 = 1 << 16;

/// As an [`Answer`], for a result that doesn't fit into one: a place in a file, or two numbers. It is below 2⁶³.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
#[must_use]
pub struct LongAnswer(i64);
impl LongAnswer {
    #[inline(always)]
    pub const fn from_number(number: i64) -> LongAnswer {
        LongAnswer(number)
    }
    /// As whoever made the call takes it.
    #[inline(always)]
    pub const fn result(self) -> Result<u64, RefusalOf<Failure>> {
        match Answer(self.0 as i32).result() {
            Err(refusal) if self.0 < 0 => Err(refusal),
            _ => Ok(self.0 as u64),
        }
    }
}
impl From<Result<u64, Refusal>> for LongAnswer {
    #[inline(always)]
    fn from(result: Result<u64, Refusal>) -> LongAnswer {
        LongAnswer(result.map_or_else(|refusal| refusal.number() as i64, |value| value as i64))
    }
}
/// A result that fits beside the errors: a number below 2³¹, or none.
pub trait Small {
    fn small(self) -> u32;
}
impl Small for () {
    #[inline(always)]
    fn small(self) -> u32 {
        answer::DONE as u32
    }
}
impl Small for layout::Disposition {
    #[inline(always)]
    fn small(self) -> u32 {
        self as u32
    }
}
impl Small for layout::Leaving {
    #[inline(always)]
    fn small(self) -> u32 {
        self as u32
    }
}
impl Small for layout::InputDemand {
    #[inline(always)]
    fn small(self) -> u32 {
        self as u32
    }
}
impl Small for layout::WaitResult {
    #[inline(always)]
    fn small(self) -> u32 {
        self as u32
    }
}
/// 0 for nothing, and one more than the value otherwise.
impl<T: Small> Small for Option<T> {
    #[inline(always)]
    fn small(self) -> u32 {
        self.map_or(0, |value| value.small().wrapping_add(1))
    }
}
impl Small for bool {
    #[inline(always)]
    fn small(self) -> u32 {
        self as u32
    }
}

/// An errno on its way to the program. Nobody there has to know which it is.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct Failure(i32);
impl Failure {
    #[inline(always)]
    pub const fn number(self) -> i32 {
        self.0
    }
    /// One that a function has passed on as a number.
    #[inline(always)]
    pub const fn of(errno: i32) -> Failure {
        Failure(errno)
    }
    /// What JavaScript answers for a wait: 0 to go on, or the errno with which the call ends.
    #[inline(always)]
    pub const fn from_wait(errno: i32) -> Result<(), Failure> {
        if errno == 0 {
            Ok(())
        } else {
            Err(Failure(errno))
        }
    }
    #[inline(always)]
    pub fn is(self, errno: Errno) -> bool {
        self.0 == errno as i32
    }
}
impl From<Errno> for Failure {
    #[inline(always)]
    fn from(errno: Errno) -> Failure {
        Failure(errno as i32)
    }
}

/// An answer and a number that comes with it: how many bytes, or the wake word to wait for. They are apart, so that no number,
/// however large, can look like an error.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
#[must_use]
pub struct Reply(u64);
impl Reply {
    #[inline(always)]
    pub const fn with(answer: Answer, value: u32) -> Reply {
        Reply((answer.0 as u32 as u64) << 32 | value as u64)
    }
    /// The answer and the number that comes with it, for a call that says more than that.
    #[inline(always)]
    pub const fn words(self) -> (Answer, u32) {
        (Answer((self.0 >> 32) as i32), self.0 as u32)
    }
    /// As whoever made the call takes it.
    #[inline(always)]
    pub const fn result(self) -> Result<u32, StopOf<Failure>> {
        let value = self.0 as u32;
        let answer = Answer((self.0 >> 32) as i32);
        let refusal = match answer.result() {
            Ok(_) => return Ok(value),
            Err(refusal) => refusal,
        };
        Err(match answer.0 {
            answer::NOT_YET => StopOf::NotYet(Seen(value)),
            answer::FROM_DISK => StopOf::FromDisk(Seen(value)),
            answer::STILL_ASKED => StopOf::StillAsked(Seen(value)),
            answer::LOOK_AT => StopOf::LookAt(Seen(value)),
            answer::LIMITED => StopOf::Limited(Seen(value)),
            answer::LIMITED_ONCE => StopOf::LimitedOnce(Seen(value)),
            _ => StopOf::Refused(refusal),
        })
    }
}
impl<E: Into<Stop>> From<Result<u32, E>> for Reply {
    #[inline(always)]
    fn from(result: Result<u32, E>) -> Reply {
        let (answer, word) = match result.map_err(E::into) {
            Ok(value) => (answer::DONE, value),
            Err(Stop::Refused(refusal)) => (refusal.number(), 0),
            Err(Stop::NotYet(Seen(word))) => (answer::NOT_YET, word),
            Err(Stop::FromDisk(Seen(word))) => (answer::FROM_DISK, word),
            Err(Stop::StillAsked(Seen(word))) => (answer::STILL_ASKED, word),
            Err(Stop::LookAt(Seen(word))) => (answer::LOOK_AT, word),
            Err(Stop::Limited(Seen(word))) => (answer::LIMITED, word),
            Err(Stop::LimitedOnce(Seen(word))) => (answer::LIMITED_ONCE, word),
        };
        Reply::with(Answer(answer), word)
    }
}

/// Beside the count of a write: the program hears of these bytes only once the disk has them, as `O_SYNC` and `O_DSYNC` want it.
pub const TO_SAVE: u32 = 1 << 31;
/// Beside [`Refusal::NotHere`], when a write has more bytes than the stage holds and there is a file at its descriptor. Its pages have
/// to be taken first. When whoever makes the call has asked for them already, another file or a stream was there at that moment.
pub const IS_FILE: u32 = 1;

/// What the kernel's `open` has made.
#[derive(Clone, Copy)]
pub enum Opened {
    /// The new descriptor.
    At(u32),
    /// The same, but `O_TRUNC` has taken only a part of a long file away. The kernel's `truncate` goes on with it.
    TooLong(u32),
    /// It is on a FIFO, and the thread keeps it. The kernel's `finish_open` gives it a descriptor, which closes with `exec` or not.
    Half { closes_with_exec: bool },
}
const _: () = assert!(open_has::HALF >= layout::kernel::MAX_FDS as u32);
impl Opened {
    #[inline(always)]
    pub fn from_small(small: u32) -> Opened {
        if small >= open_has::TOO_LONG {
            return Opened::TooLong(small - open_has::TOO_LONG);
        }
        if small >= open_has::HALF {
            let closes_with_exec = small != open_has::HALF;
            return Opened::Half { closes_with_exec };
        }
        Opened::At(small)
    }
}
impl Small for Opened {
    #[inline(always)]
    fn small(self) -> u32 {
        match self {
            Opened::At(fd) => fd,
            Opened::TooLong(fd) => open_has::TOO_LONG + fd,
            Opened::Half { closes_with_exec } => open_has::HALF + closes_with_exec as u32,
        }
    }
}
/// The bit of a call's number that says to follow a link at the end of the path. It is above whatever else the number says.
pub mod follow {
    use crate::layout::{may, store};
    /// Of `chmod`, above the permissions.
    pub const WITH_MODE: i32 = store::PERMISSIONS + 1;
    /// Of `access`, above what somebody wants to do with the file.
    pub const WITH_RIGHTS: i32 = (may::READ | may::WRITE | may::SEARCH) + 1;
}
/// Where a relative path starts, when that is no descriptor.
pub mod start {
    /// Where the process works.
    pub const AT_CWD: i32 = -2;
    /// What the thread has kept since its call has waited for the disk or the page, for the first path of the call and for the second.
    pub const KEPT: i32 = -3;
    pub const KEPT_TOO: i32 = -4;
}
/// What the kernel answers to one step of a call when there is more to do.
pub const MORE: u32 = true as u32;

/// Bytes cross between two modules in registers, so many at a time.
pub const REGISTERS: u32 = 64;
/// Beside the length of a path that has all of its bytes on the stage. Then those in registers mean nothing. The part beside the
/// program can't load 64 bytes at once when the program's memory ends before that.
pub const ON_STAGE: u32 = 1 << 31;
/// In the place of all that. The path goes on where the last try has left a folder of the computer, and the host has said in the Worker's
/// area how, see `left` in `layout`. No path of a program is sent like this.
pub const LED: u32 = ON_STAGE;
