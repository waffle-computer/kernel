//! The list of what a change has overwritten. There is one, in the tables, and TypeScript has the same: a word is written down
//! with its address before it changes, and then the count is. Whoever finds the lock with somebody who is gone puts the words
//! back, whichever language wrote them down.
//!
//! Only the end of a Worker makes others look at the list, and then everything it stored is there. So all that counts is that
//! engines keep plain stores in the order they have here, and leave none out.
use crate::abi::stored::Stored;
use crate::at;
use crate::free::Unread;
use crate::layout::{inode, store};
use crate::lock::Quiet;
use crate::rows::{Cut, Field, row_at};
use crate::tables::store::head;
use crate::word::{Unnoted, Word};
use core::marker::PhantomData;
use core::ops::Deref;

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

/// One word more, behind `count` others. Answers how many they are then.
#[inline(never)]
fn write_down(count: u32, place: u32) -> u32 {
    if count >= MOST {
        crate::trap();
    }
    let entry = entry(count);
    entry.place.put(place / WORD);
    entry.before.put(entry.word().get());
    count + 1
}
/// Words that are written down, and how many. `mark` makes the count known, and from then on they are put back.
pub struct Notes<'held> {
    count: u32,
    /// How many of them are known.
    marked: u32,
    quiet: Quiet<'held>,
}
impl<'held> Notes<'held> {
    /// None yet. The list is empty whenever somebody takes the lock.
    #[inline(always)]
    pub(crate) fn none(quiet: Quiet<'held>) -> Notes<'held> {
        Notes {
            count: 0,
            marked: 0,
            quiet,
        }
    }
    /// Behind those that are marked already.
    #[inline(always)]
    pub(crate) fn so_far(quiet: Quiet<'held>) -> Notes<'held> {
        let count = head().undo().get() as u32;
        Notes {
            count,
            marked: count,
            quiet,
        }
    }
    /// Writes down what a word says, or both words of a time.
    #[inline(always)]
    pub fn note<'word, T: Stored>(&mut self, word: &'word Word<T>) -> Noted<'word, T> {
        let first = word.place();
        self.count = write_down(self.count, first);
        if size_of::<Word<T>>() as u32 > WORD {
            self.count = write_down(self.count, first + WORD);
        }
        Noted(word)
    }
    /// [`Notes::note`] with all of it in the caller, for a call that is hot.
    #[inline(always)]
    pub fn note_hot<'word, T: Stored>(&mut self, word: &'word Word<T>) -> Noted<'word, T> {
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
        Noted(word)
    }
    /// From here on all of them are put back when the change is cut short, so they may change.
    #[inline(always)]
    pub fn mark(&mut self) -> Marked<'_> {
        // Somebody has used `Locked::set` meanwhile, and that went onto the list over what was written down here.
        if !head().undo().is(self.marked as i32) {
            crate::trap();
        }
        self.mark_alone()
    }
    /// The same, where nobody else can write anything down.
    #[inline(always)]
    pub(crate) fn mark_alone(&mut self) -> Marked<'_> {
        self.marked = self.count;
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
/// A word that is written down. Nothing else can change with a [`Marked`].
pub struct Noted<'word, T: Stored>(&'word Word<T>);
impl<T: Stored> Clone for Noted<'_, T> {
    #[inline(always)]
    fn clone(&self) -> Self {
        *self
    }
}
impl<T: Stored> Copy for Noted<'_, T> {}
impl<T: Stored> Deref for Noted<'_, T> {
    type Target = Word<T>;
    #[inline(always)]
    fn deref(&self) -> &Word<T> {
        self.0
    }
}
/// What was noted may change now. As long as this is there, nothing more is noted.
#[derive(Clone, Copy)]
pub struct Marked<'notes>(PhantomData<&'notes ()>);
impl Marked<'_> {
    #[inline(always)]
    pub fn put<T: Stored>(self, word: Noted<T>, value: T::Written) {
        word.0.put(value);
    }
    /// Fills in a word that nobody relies on yet, see [`Unnoted`]. No undo puts it back.
    #[inline(always)]
    pub fn fill<W: Unnoted>(self, word: W, value: <W::What as Stored>::Written) {
        word.word().put(value);
    }
    /// A word that is written down can be filled in later in the same change. An undo puts back what it said before.
    #[inline(always)]
    pub fn later<T: Stored>(self, word: Noted<'static, T>) -> Unread<T> {
        Unread::of(word.0)
    }
}

/// What a word said before the change that this Worker makes. That looks through all that is written down, so it is for what happens
/// seldom.
#[inline(never)]
pub(crate) fn before(word: &Word<i32>) -> i32 {
    let place = word.place() / WORD;
    let first = (0..head().undo().get() as u32)
        .map(entry)
        .find(|entry| entry.place.is(place));
    first.map_or_else(|| word.get(), |entry| entry.before.get())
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
/// The same for a change that readers wait for.
#[inline(never)]
pub(crate) fn undo_with_readers() {
    put_back(head().undo().get() as u32);
    head().undo().store(0);
}

/// Whoever had the lock stopped in the middle: takes its change back, or finishes it when it was done but for its readers. The
/// lock is the caller's, see `lock::take_over` and `lock::abandon`. Answers how many words were put back, or minus the number of a
/// finished change. Twice does no harm.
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
