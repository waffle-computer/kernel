//! A short change that is made as a whole. A call looks at everything first and says what it is going to do. Then it writes down
//! every word that others rely on, marks them, and changes them. Nothing can refuse after the look, so only a call that was cut
//! short is ever taken back.
//!
//! A longer change that goes from table to table uses [`crate::lock::with`] instead, which writes each word down when it changes.
//! One of names or inodes uses [`crate::edit::edit`], because their readers take no lock.
use crate::abi::stored::Stored;
use crate::abi::{Refusal, Small};
use crate::ids::WorkerId;
use crate::lock::{Held, Outside, Quiet};
use crate::undo::{Marked, Noted, Notes};
use crate::word::{Unnoted, Word};

pub struct Change<'held> {
    notes: Notes<'held>,
}
/// Makes a change. `look` finds out what to do, or refuses, and changes nothing. `make` does it, and cannot fail: what it gives is
/// an answer, which an error is not.
///
/// `Refusal::Busy` as in [`crate::lock::with`].
#[inline(always)]
pub fn commit<P, T: Small>(
    outside: &mut Outside,
    worker: WorkerId,
    look: impl FnOnce(Quiet<'_>) -> Result<P, Refusal>,
    make: impl FnOnce(&mut Change<'_>, P) -> T,
) -> Result<T, Refusal> {
    let Some(held) = Held::take_rarely(outside, worker) else {
        return Err(Refusal::Busy);
    };
    let plan = match look(held.quiet()) {
        Ok(plan) => plan,
        Err(refusal) => {
            held.end_rarely(false);
            return Err(refusal);
        }
    };
    let mut change = Change {
        notes: Notes::none(held.quiet()),
    };
    let made = make(&mut change, plan);
    held.end_rarely(false);
    Ok(made)
}
/// [`commit`] with all of it in the caller, for a call that is hot.
#[inline(always)]
pub fn commit_hot<P, T: Small>(
    outside: &mut Outside,
    worker: WorkerId,
    look: impl FnOnce(Quiet<'_>) -> Result<P, Refusal>,
    make: impl FnOnce(&mut Change<'_>, P) -> T,
) -> Result<T, Refusal> {
    let Some(held) = Held::take(outside, worker) else {
        return Err(Refusal::Busy);
    };
    let plan = match look(held.quiet()) {
        Ok(plan) => plan,
        Err(refusal) => {
            held.release();
            return Err(refusal);
        }
    };
    let mut change = Change {
        notes: Notes::none(held.quiet()),
    };
    let made = make(&mut change, plan);
    held.savepoint();
    held.release();
    Ok(made)
}
impl<'held> Change<'held> {
    /// Writes down what a word says.
    #[inline(always)]
    pub fn note<'word, T: Stored>(&mut self, word: &'word Word<T>) -> Noted<'word, T> {
        self.notes.note(word)
    }
    /// [`Change::note`] with all of it in the caller, for a call that is hot.
    #[inline(always)]
    pub fn note_hot<'word, T: Stored>(&mut self, word: &'word Word<T>) -> Noted<'word, T> {
        self.notes.note_hot(word)
    }
    /// The list itself, for a part of the change that is also made without this.
    #[inline(always)]
    pub fn notes(&mut self) -> &mut Notes<'held> {
        &mut self.notes
    }
    #[inline(always)]
    pub fn quiet(&self) -> Quiet<'held> {
        self.notes.quiet()
    }
    /// Fills in a word that nobody relies on yet, see [`Unnoted`]. No undo puts it back.
    #[inline(always)]
    pub fn fill<W: Unnoted>(&self, word: W, value: <W::What as Stored>::Written) {
        word.word().put(value);
    }
    /// From here on what was noted may change.
    #[inline(always)]
    pub fn mark(&mut self) -> Marked<'_> {
        self.notes.mark_alone()
    }
}
