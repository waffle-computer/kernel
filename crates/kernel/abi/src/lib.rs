//! What the kernel's module, the module beside each program and the TypeScript around them say to each other.
#![no_std]

/// What a call answers, in one register.
///
/// - 0 or more is its result.
/// - A small negative number is an errno.
/// - The four below the errnos say that the call is not over. Nothing has changed then, so it can be made again as it was.
///
/// It is a number and no enum with fields, because the compiler returns those through a stack in memory.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct Answer(pub i32);
impl Answer {
    pub const DONE: Answer = Answer(0);
    /// The caller has to wait until its wake word is no longer the one that comes with this answer. It is on the list of
    /// whoever will change that word.
    pub const NOT_YET: Answer = Answer(-0x1_0000);
    /// The descriptor is a file, and its bytes are read without the lock: ask `read_file`.
    pub const IS_FILE: Answer = Answer(-0x1_0001);
    /// Somebody else has the lock for longer than it takes to look a few times, or this Worker has a change open that a trap
    /// cut short, or it was told to stop. JavaScript waits, repairs or leaves, and then the call is made again.
    pub const BUSY: Answer = Answer(i32::MIN + 1);
    /// This call is not written in Rust, or not for this case. It exists as long as the TypeScript core stands beside this one.
    pub const NOT_HERE: Answer = Answer(i32::MIN);

    #[inline(always)]
    pub const fn error(errno: i32) -> Answer {
        Answer(-errno)
    }
    /// The call failed or is not over.
    #[inline(always)]
    pub const fn is_negative(self) -> bool {
        self.0 < 0
    }
    /// It needs JavaScript before it can go on: `BUSY` or `NOT_HERE`.
    #[inline(always)]
    pub const fn needs_help(self) -> bool {
        self.0 <= Answer::BUSY.0
    }
}

/// Who is calling: the slot of a thread, and the number of its Worker above that.
pub const SLOT_BITS: u32 = 16;
pub const SLOT: u32 = (1 << SLOT_BITS) - 1;

/// Bytes cross in registers, so many at a time.
pub const REGISTERS: u32 = 64;
