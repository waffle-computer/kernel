//! The list of what a change has overwritten. There is one, in the tables, and TypeScript has the same: a word is written down
//! with its address before it changes, and then the count is. Whoever finds the lock with somebody who is gone puts the words
//! back, whichever language wrote them down.
//!
//! Only the end of a Worker makes others look at the list, and then everything it stored is there. So all that counts is that
//! engines keep plain stores in the order they have here, and leave none out.
use crate::at;
use crate::layout::{head, inode, store};
use crate::rows::head;
use crate::table::*;

const WORD: u32 = 4;
/// The address of a word, counted in words from the start of the memory, and what was there.
const ENTRY_BYTES: u32 = 2 * WORD;

/// Words that are written down, and how many. `mark` makes the count known, and from then on they are put back.
pub struct Notes {
    count: u32,
}
impl Notes {
    /// None yet. The list is empty whenever somebody takes the lock.
    #[inline(always)]
    pub(crate) fn none() -> Notes {
        Notes { count: 0 }
    }
    /// Behind those that are marked already.
    #[inline(always)]
    pub fn so_far() -> Notes {
        Notes {
            count: get(head(head::UNDO)) as u32,
        }
    }
    #[inline(always)]
    pub fn note(&mut self, at: At) {
        if self.count == store::UNDO_PAIRS as u32 {
            too_many();
        }
        let entry = entry(self.count);
        put(entry, (at / WORD) as i32);
        put(entry + WORD, get(at));
        self.count += 1;
    }
    /// Both halves of a time.
    #[inline(always)]
    pub fn note_long(&mut self, at: At) {
        self.note(at);
        self.note(at + WORD);
    }
    #[inline(always)]
    pub fn mark(&self) {
        put(head(head::UNDO), self.count as i32);
    }
    /// The change is done, and its readers are let in again, see `settle`.
    #[inline(always)]
    pub(crate) fn mark_done(&self) {
        store(head(head::UNDO), -(self.count as i32));
        load(head(head::UNDO));
    }
}
#[inline(always)]
fn entry(index: u32) -> At {
    at::undo() + index * ENTRY_BYTES
}
/// A trap. The next call of this Worker takes the change back.
#[cold]
#[inline(never)]
fn too_many() -> ! {
    core::arch::wasm32::unreachable()
}

/// Puts back what this Worker's own change has marked, the newest first. No reader waits for any of it.
#[inline(never)]
pub(crate) fn undo() {
    let mut left = get(head(head::UNDO)) as u32;
    while left > 0 {
        left -= 1;
        put(get(entry(left)) as u32 * WORD, get(entry(left) + WORD));
    }
    put(head(head::UNDO), 0);
}

/// Whoever had the lock stopped in the middle: takes its change back, or finishes it when it was done but for its readers. The
/// lock is the caller's, see `Held::take_over`. Answers how many words were put back, or minus the number of a finished change. Twice does no harm.
#[inline(never)]
pub(crate) fn settle() -> i32 {
    let count = load(head(head::UNDO));
    if count < 0 {
        close_sequences(-count as u32)
    } else {
        put_back(count as u32)
    }
    store(head(head::UNDO), 0);
    count
}
/// Lets readers in again. Each sequence word that a change opened is in its list once.
fn close_sequences(count: u32) {
    for index in 0..count {
        let at = get(entry(index)) as u32 * WORD;
        if is_sequence(at) && get(at) & 1 != 0 {
            store(at, get(at).wrapping_add(1));
        }
    }
}
/// Readers are let in last: one that comes before a name is back would remember the wrong one for good. Their sequence words move
/// on instead of going back, so that no reader takes what it saw for whole.
fn put_back(count: u32) {
    for index in (0..count).rev() {
        let at = get(entry(index)) as u32 * WORD;
        if !is_sequence(at) {
            store(at, get(entry(index) + WORD));
        }
    }
    for index in 0..count {
        let at = get(entry(index)) as u32 * WORD;
        if is_sequence(at) {
            store(at, get(entry(index) + WORD).wrapping_add(2));
        }
    }
}
/// Whether this is a word that is odd while something changes.
fn is_sequence(at: At) -> bool {
    if at == head(head::NAMES) || at == head(head::MOVED) {
        return true;
    }
    at >= at::inodes() && at < at::dentries() && (at - at::inodes()) % inode::WORDS == inode::SEQ
}
