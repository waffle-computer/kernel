//! A short change that is made as a whole. A call looks at everything first and says what it is going to do. Then it writes down
//! every word that others rely on, marks them, and changes them. Nothing can refuse after the look, so only a call that was cut
//! short is ever taken back.
//!
//! A longer change that goes from table to table uses [`crate::lock::with`] instead, which writes each word down when it changes.
use crate::abi::stored::Stored;
use crate::abi::{Refusal, Small};
use crate::ids::{InodeId, WorkerId};
use crate::layout::DiskState;
use crate::lock::{Held, Outside, Quiet};
use crate::tables::store::{Inode, head, page_count};
use crate::undo::{Marked, Noted, Notes};
use crate::word::{Unnoted, Word};

pub struct Change<'held> {
    notes: Notes<'held>,
    /// The new inode and its directory, while readers wait for them.
    opened: Option<(InodeId, InodeId)>,
    is_for_disk: bool,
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
        opened: None,
        is_for_disk: false,
    };
    let made = make(&mut change, plan);
    let Change {
        notes,
        opened,
        is_for_disk,
    } = change;
    if is_for_disk {
        count_change();
    }
    if let Some((made, parent)) = opened {
        let_readers_in(&notes, made.row(), parent.row());
    }
    held.savepoint();
    if is_for_disk {
        tell_disk();
    }
    held.release();
    Ok(made)
}
impl<'held> Change<'held> {
    /// Writes down what a word says.
    #[inline(always)]
    pub fn note<'word, T: Stored>(&mut self, word: &'word Word<T>) -> Noted<'word, T> {
        self.notes.note(word)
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
    /// The disk Worker has something to save.
    #[inline(always)]
    pub fn is_for_disk(&mut self) {
        self.is_for_disk = true;
    }
    /// Lets readers of names, of a new inode and of its directory wait from here on. This marks all notes. Only once in a change:
    /// a second pair would be let in at the end, and the readers of the first would wait for ever.
    #[inline(always)]
    pub fn open(&mut self, made: InodeId, parent: InodeId) -> Marked<'_> {
        if self.opened.is_some() {
            crate::trap();
        }
        self.opened = Some((made, parent));
        let (names, own, directory) = (head().names(), made.row().seq(), parent.row().seq());
        self.note(names);
        self.note(own);
        self.note(directory);
        let marked = self.mark();
        bump(own);
        bump(directory);
        // On ARM a plain store may move above an atomic one, but not above the atomic load behind it.
        names.store(names.get().wrapping_add(1));
        names.load();
        marked
    }
}
/// While the change can still be undone: one too many does no harm, and one that was not counted would.
#[inline(always)]
fn count_change() {
    bump(head().changes());
}
#[inline(always)]
fn let_readers_in(notes: &Notes, own: &Inode, directory: &Inode) {
    // The mark comes before the first reader can see the change: whoever finds it from here on finishes it.
    notes.mark_done();
    bump(own.seq());
    bump(directory.seq());
    head().names().store(head().names().get().wrapping_add(1));
}
#[inline(always)]
fn bump(word: &Word<i32>) {
    word.put(word.get().wrapping_add(1));
}
/// The disk Worker saves changes. Wake it if it sleeps, or if it waits for a quiet moment and too much has piled up.
#[inline(never)]
pub(crate) fn tell_disk() {
    let word = head().disk_state();
    let Some(state) = word.load() else {
        return;
    };
    let is_asleep = match state {
        DiskState::Idle => true,
        DiskState::Gathering => head().dirty_page_count().get() > page_count() / 4,
        DiskState::Awake => false,
    };
    if is_asleep && word.exchange(state, DiskState::Awake) {
        head().disk_wake().wake();
    }
}
