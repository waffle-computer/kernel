//! The words that there is one of for the whole page. They are at the start of the memory.
use super::files::WaitList;
use super::processes::{Pid, Status};
use crate::at;
use crate::ids::{FileId, PipeId, Slot};
use crate::layout::{Over, global};
use crate::rows::Field;
use crate::word::{Hint, OrZero, Word};

macro_rules! globals {
    ($($(#[$about:meta])* $name:ident: $Type:ty = $PLACE:ident;)+) => {$(
        $(#[$about])*
        #[inline(always)]
        pub fn $name() -> &'static $Type {
            const {
                assert!(global::$PLACE != 0 && global::$PLACE as usize % align_of::<$Type>() == 0);
                assert!(global::$PLACE as usize + size_of::<$Type>() <= global::WORDS as usize);
            };
            // SAFETY: the checks above say that it is aligned, not at 0, and among these words, which are in every memory.
            unsafe { fixed(global::$PLACE) }
        }
    )+};
}
/// How many processors programs hear of.
#[inline(always)]
pub fn processors() -> u32 {
    at::processors()
}
/// All that programs could ever share: the tables, the contents of files and the pipes, in bytes.
#[inline(always)]
pub fn memory_bytes() -> u64 {
    const PAGE_BITS: u32 = 16;
    (core::arch::wasm32::memory_size(0) as u64) << PAGE_BITS
}
/// # Safety
///
/// The caller must ensure that `place` is not 0, aligned for `T`, and that all of a `T` is in the memory there.
#[inline(always)]
unsafe fn fixed<T: Field>(place: u32) -> &'static T {
    // SAFETY: by the contract of this function the place is right. By that of `Field`, any bits are a value, in cells.
    unsafe { &*(place as *const T) }
}
globals! {
    /// The number that the next process gets, or 0 before the first.
    next_pid: Word<Pid> = NEXT_PID;
    /// The numbers have begun again, so each has to be looked for.
    pids_again: Word<bool> = PIDS_AGAIN;
    /// Where to look first for a free row.
    file_hint: Hint<FileId> = FILE_HINT;
    pipe_hint: Hint<PipeId> = PIPE_HINT;
    /// How many blocks somebody has.
    blocks: Word<u32> = BLOCKS;
    /// How much memory programs have asked for. Nothing here uses it.
    demand: Word<i32> = DEMAND;
    /// Process number 1.
    first: Word<OrZero<Slot>> = FIRST;
    over: Word<Over> = OVER;
    over_status: Word<Status> = OVER_STATUS;
    over_wake: Word<i32> = OVER_WAKE;
    /// 0 for no limit.
    process_limit: Word<u32> = PROCESS_LIMIT;
    /// How many programs wait for a Worker.
    queued: Word<u32> = QUEUED;
    /// How many processes are stopped.
    stopped: Word<u32> = STOPPED;
    /// The page has left something to do.
    notes: Word<bool> = NOTES;
    /// Whether any process has a lock on a file.
    locks: Word<bool> = LOCKS;
    /// All rows from here on are free.
    proc_high: Word<u32> = PROC_HIGH;
    /// The longest idle time that `/proc` has told anybody, in ticks.
    idle: Word<u32> = IDLE;
    /// Up to when the load averages count, in ticks, and for how many milliseconds programs had run by then.
    load_at: Word<u32> = LOAD_AT;
    load_ran: Word<u32> = LOAD_RAN;
    /// Those of the last minute, of five and of fifteen, see `proc::load`.
    load_one: Word<u32> = LOAD_ONE;
    load_five: Word<u32> = LOAD_FIVE;
    load_fifteen: Word<u32> = LOAD_FIFTEEN;
    /// Who waits for the disk Worker.
    disk_wait: WaitList = DISK_WAIT;
}
