//! The list of what a change has overwritten. There is one, in the tables, and TypeScript has the same: a word is written down
//! with its address before it changes, and then the count is. Whoever finds the lock with somebody who is gone puts the words
//! back, whichever language wrote them down.
//!
//! Only the end of a Worker makes others look at the list, and then everything it stored is there. So all that counts is that
//! engines keep plain stores in the order they have here, and leave none out.
use crate::abi::stored::Stored;
use crate::at;
use crate::layout::{inode, store};
use crate::lock::Quiet;
use crate::rows::{Cut, Field, row_at};
use crate::tables::store::head;
use crate::word::Word;
use core::marker::PhantomData;

const WORD: u32 = 4;
const MOST: u32 = store::UNDO_PAIRS as u32;

/// Which word it is, and what it said.
#[repr(C)]
struct Entry {
    /// Counted in words from the start of the memory.
    place: Word<u32>,
    before: Word<i32>,
}
// SAFETY: two words, without anything between them.
unsafe impl Field for Entry {}
#[inline(always)]
fn entry(index: u32) -> &'static Entry {
    // SAFETY: a page tells where it has put the list, which has room for `MOST` entries.
    let list: &'static [Entry; MOST as usize] = unsafe { row_at(at::undo(), 0) };
    list.at(index)
}
impl Entry {
    /// The word that it is about.
    #[inline(always)]
    fn word(&self) -> &'static Word<i32> {
        // SAFETY: whoever writes something down writes the place of a word of the tables, in TypeScript as here. Such a place
        // is in the memory and not 0, because the words of the tables begin behind that.
        unsafe { row_at(self.place.get().wrapping_mul(WORD), 0) }
    }
}

/// Words that are written down, and how many. `mark` makes the count known, and from then on they are put back.
pub struct Notes<'held> {
    count: u32,
    quiet: Quiet<'held>,
}
impl<'held> Notes<'held> {
    /// None yet. The list is empty whenever somebody takes the lock.
    #[inline(always)]
    pub(crate) fn none(quiet: Quiet<'held>) -> Notes<'held> {
        Notes { count: 0, quiet }
    }
    /// Behind those that are marked already.
    #[inline(always)]
    pub(crate) fn so_far(quiet: Quiet<'held>) -> Notes<'held> {
        Notes {
            count: head().undo().get() as u32,
            quiet,
        }
    }
    /// Writes down what a word says, or both words of a time.
    #[inline(always)]
    pub fn note<T: Stored>(&mut self, word: &Word<T>) {
        let first = word.place() / WORD;
        for place in first..first + size_of::<Word<T>>() as u32 / WORD {
            if self.count >= MOST {
                crate::trap();
            }
            let entry = entry(self.count);
            entry.place.put(place);
            entry.before.put(entry.word().get());
            self.count += 1;
        }
    }
    /// From here on all of them are put back when the change is cut short, so they may change.
    #[inline(always)]
    pub fn mark(&mut self) -> Marked<'_> {
        head().undo().put(self.count as i32);
        Marked(PhantomData)
    }
    /// The change is done, and its readers are let in again, see `settle`.
    #[inline(always)]
    pub(crate) fn mark_done(&self) {
        head().undo().store(-(self.count as i32));
        head().undo().load();
    }
    #[inline(always)]
    pub fn quiet(&self) -> Quiet<'held> {
        self.quiet
    }
}
/// What was noted may change now. As long as this is there, nothing more is noted.
#[derive(Clone, Copy)]
pub struct Marked<'notes>(PhantomData<&'notes ()>);
impl Marked<'_> {
    /// Changes a word that is written down.
    #[inline(always)]
    pub fn put<T: Stored>(self, word: &Word<T>, value: T::Written) {
        word.put(value);
    }
    /// Fills in a word that nobody relies on yet, such as one of a row that is free. No undo puts it back.
    #[inline(always)]
    pub fn fill<T: Stored>(self, word: &Word<T>, value: T::Written) {
        word.put(value);
    }
}

/// Puts back what this Worker's own change has marked, the newest first. No reader waits for any of it.
#[inline(never)]
pub(crate) fn undo() {
    let count = head().undo().get() as u32;
    for index in (0..count).rev() {
        let entry = entry(index);
        entry.word().put(entry.before.get());
    }
    head().undo().put(0);
}

/// Whoever had the lock stopped in the middle: takes its change back, or finishes it when it was done but for its readers. The
/// lock is the caller's, see `lock::take_over`. Answers how many words were put back, or minus the number of a finished change.
/// Twice does no harm.
#[inline(never)]
pub(crate) fn settle() -> i32 {
    let count = head().undo().load();
    if count < 0 {
        close_sequences(count.unsigned_abs());
    } else {
        put_back(count.unsigned_abs());
    }
    head().undo().store(0);
    count
}
/// Lets readers in again. Each sequence word that a change opened is in its list once.
fn close_sequences(count: u32) {
    for index in 0..count {
        let word = entry(index).word();
        if is_sequence(word) && word.get() & 1 != 0 {
            word.store(word.get().wrapping_add(1));
        }
    }
}
/// Readers are let in last: one that comes before a name is back would remember the wrong one for good. Their sequence words move
/// on instead of going back, so that no reader takes what it saw for whole.
fn put_back(count: u32) {
    for index in (0..count).rev() {
        let entry = entry(index);
        if !is_sequence(entry.word()) {
            entry.word().store(entry.before.get());
        }
    }
    for index in 0..count {
        let entry = entry(index);
        if is_sequence(entry.word()) {
            entry.word().store(entry.before.get().wrapping_add(2));
        }
    }
}
/// Whether this is a word that is odd while something changes.
fn is_sequence(word: &Word<i32>) -> bool {
    let place = word.place();
    if place == head().names().place() || place == head().moved().place() {
        return true;
    }
    place >= at::inodes()
        && place < at::dentries()
        && (place - at::inodes()) % inode::WORDS == inode::SEQ
}
