//! A file in a socket's receive queue, or waiting for its last close.
use super::sockets::Network;
use crate::ids::FileId;
use crate::layout::{Place, network, passed_file, region};
use crate::rows::{row, row_at};
use crate::word::{Named, OrZero, Word};
use core::num::NonZeroU32;

/// Unlike a socket table, the table has a little over a power of two rows.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
// Safety invariant: at least 1, and at most `MOST`.
pub struct PassedId(NonZeroU32);
impl PassedId {
    pub const MOST: u32 = region::MAX_PASSED_FILES as u32;

    #[inline(always)]
    pub fn all() -> impl Iterator<Item = PassedId> {
        (0..Self::MOST).map(|index| PassedId(NonZeroU32::MIN.saturating_add(index)))
    }

    #[inline(always)]
    pub fn row(self) -> &'static PassedFile {
        const BASE: u32 = region::PASSED_FILE_BASE as u32 * size_of::<u32>() as u32;
        // SAFETY: by the invariant the number is in `1..=MOST`. The generated region has `MOST` aligned rows.
        unsafe { row_at(BASE, self.0.get() - 1) }
    }
    /// The file of a row that a queue leads to. Each has one until the change that takes the row off its queue. Without one the tables
    /// are broken, and `place` says in which kind of queue.
    #[inline(always)]
    pub fn file(self, place: Place) -> FileId {
        match self.row().file().get() {
            Some(file) => file,
            None => crate::broken(place, self.0.get()),
        }
    }
}
impl Named for PassedId {
    #[inline(always)]
    fn from_word(word: i32) -> Option<Self> {
        NonZeroU32::new(word as u32)
            .filter(|id| id.get() <= Self::MOST)
            .map(PassedId)
    }
    #[inline(always)]
    fn word(self) -> i32 {
        self.0.get() as i32
    }
}
row! {
    PassedFile at passed_file, passed_file::WORDS, aligned 4 {
        file: Word<OrZero<FileId>> = FILE;
        next: Word<OrZero<PassedId>> = NEXT;
        from: Word<u32> = FROM;
        until: Word<u32> = UNTIL;
    }
}

impl Network {
    #[inline(always)]
    pub fn first_dropped() -> &'static Word<OrZero<PassedId>> {
        Self::word::<_, { network::FIRST_DROPPED }>()
    }
    #[inline(always)]
    pub fn last_dropped() -> &'static Word<OrZero<PassedId>> {
        Self::word::<_, { network::LAST_DROPPED }>()
    }
    #[inline(always)]
    pub fn passed() -> &'static Word<u32> {
        Self::word::<_, { network::PASSED }>()
    }
    #[inline(always)]
    pub fn sockets_passed() -> &'static Word<u32> {
        Self::word::<_, { network::SOCKETS_PASSED }>()
    }
    #[inline(always)]
    pub fn search_due() -> &'static Word<bool> {
        Self::word::<_, { network::SEARCH_DUE }>()
    }
}
