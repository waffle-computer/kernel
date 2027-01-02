//! The words that there is one of for the whole page. They are at the start of the memory.
use super::files::WaitList;
use super::memory_groups::{Loss, RunnerId};
use super::processes::{Pid, Status};
use crate::abi::times::Moment;
use crate::at;
use crate::ids::{FileId, PipeId, Slot};
use crate::layout::{Over, global, region};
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
/// # Safety
///
/// The caller must ensure that `place` is not 0, aligned for `T`, and that all of a `T` is in the memory there.
#[inline(always)]
unsafe fn fixed<T: Field>(place: u32) -> &'static T {
    // SAFETY: by the contract of this function the place is right. By that of `Field`, any bits are a value, in cells.
    unsafe { &*(place as *const T) }
}
/// The latest moment that the clock has told anybody, see `clock.rs` of the core. It is not beside the others, because every look at the
/// clock changes it.
#[inline(always)]
pub fn told() -> &'static Word<Moment> {
    const CACHE_LINE: u32 = 64;
    const PLACE: u32 = region::TOLD_BASE as u32 * size_of::<i32>() as u32;
    const _: () = assert!(
        PLACE.is_multiple_of(CACHE_LINE)
            && region::TOLD_WORDS as u32 * size_of::<i32>() as u32 == CACHE_LINE
    );
    // SAFETY: by the line above it is aligned, and every memory has this place for nothing else.
    unsafe { fixed(PLACE) }
}
globals! {
    /// When the system began, on the clock that nobody can set. The page says it before anything runs.
    began: Word<f64> = BEGAN;
    /// The number that the next process gets, or 0 before the first.
    next_pid: Word<Pid> = NEXT_PID;
    /// The numbers have begun again, so each has to be looked for.
    pids_again: Word<bool> = PIDS_AGAIN;
    /// Where to look first for a free row.
    file_hint: Hint<FileId> = FILE_HINT;
    pipe_hint: Hint<PipeId> = PIPE_HINT;
    /// How many blocks somebody has.
    blocks: Word<u32> = BLOCKS;
    /// How many Workers are gone, how many had the lock then, how many of these were in the middle of a change, and how many words
    /// of it were put back.
    deaths: Word<u32> = DEATHS;
    locks_recovered: Word<u32> = LOCKS_RECOVERED;
    updates_undone: Word<u32> = UPDATES_UNDONE;
    words_undone: Word<u32> = WORDS_UNDONE;
    /// How often a Worker found that all programs have what they may, and asked the others for what they only keep.
    starving: Word<i32> = STARVING;
    /// The same when its engine had no memory.
    exhausted: Word<i32> = EXHAUSTED;
    /// The page sleeps on this word until somebody needs another Worker.
    demand: Word<i32> = DEMAND;
    /// How many more Workers may come. The page changes it.
    room: Word<u32> = ROOM;
    /// How often a Worker had nothing to do any more.
    uses: Word<i32> = USES;
    /// Process number 1.
    first: Word<OrZero<Slot>> = FIRST;
    over: Word<Over> = OVER;
    over_status: Word<Status> = OVER_STATUS;
    over_wake: Word<i32> = OVER_WAKE;
    /// 0 for no limit.
    process_limit: Word<u32> = PROCESS_LIMIT;
    /// How many pages all shared memories may become together, plus one, or 0 for no limit.
    memory_limit: Word<u32> = MEMORY_LIMIT;
    /// Where the tables were first found broken, see [`broken`](crate::broken).
    broken: Word<u32> = BROKEN;
    /// How many programs wait for a Worker.
    queued: Word<u32> = QUEUED;
    /// How many processes are stopped.
    stopped: Word<u32> = STOPPED;
    /// Terminals that whoever has the lock next looks after, a bit each.
    notes: Word<u32> = NOTES;
    /// Terminals with something to draw that the page has not looked at yet, and the word that wakes it.
    screens: Word<u32> = SCREENS;
    screen_wake: Word<i32> = SCREEN_WAKE;
    /// How many locks there are on files.
    locks: Word<u32> = LOCKS;
    /// All rows from here on are free.
    proc_high: Word<u32> = PROC_HIGH;
    /// From this row on, there has never been a `signalfd`.
    signal_file_high: Word<u32> = SIGNAL_FILE_HIGH;
    /// Highest one-based row ever used for a mapped part. Freeing it does not lower the bound.
    part_high: Word<u32> = PART_HIGH;
    /// The longest idle time that `/proc` has told anybody, in ticks.
    idle: Word<u32> = IDLE;
    /// Up to when the load averages count, in ticks, and for how many milliseconds programs had run by then.
    load_at: Word<u32> = LOAD_AT;
    load_ran: Word<u32> = LOAD_RAN;
    /// Those of the last minute, of five and of fifteen, see `proc::load`.
    load_one: Word<u32> = LOAD_ONE;
    load_five: Word<u32> = LOAD_FIVE;
    load_fifteen: Word<u32> = LOAD_FIFTEEN;
    /// So many processes may share one memory, and so many of them were lost.
    most_members: Word<u32> = MOST_MEMBERS;
    /// So many pages may they have for themselves together.
    most_member_pages: Word<u32> = MOST_MEMBER_PAGES;
    losses: Word<Loss> = LOSSES;
    /// The last one that got a number.
    runners: Word<OrZero<RunnerId>> = RUNNERS;
    /// Where to look first for a free row of the memory groups. All from the second number on were never used.
    group_row_hint: Hint<u32> = GROUP_ROW_HINT;
    group_row_high: Word<u32> = GROUP_ROW_HIGH;
    /// Who waits for the disk Worker.
    disk_wait: WaitList = DISK_WAIT;
}
