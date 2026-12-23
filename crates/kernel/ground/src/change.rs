//! A short change that is made as a whole. A call looks at everything first. Then it writes down every word that others rely on,
//! marks them, and changes them. Nothing fails after the first mark, so only a call that was cut short is ever taken back.
//!
//! A longer change that goes from table to table uses [`Locked`] instead, which writes each word down when it changes.
use crate::at;
use crate::layout::{disk_state, head, inode};
use crate::lock::{Held, Locked};
use crate::rows::{head, inode_row};
use crate::table::*;
use crate::undo::Notes;

pub struct Change {
    held: Held,
    pub notes: Notes,
    /// The new inode and its directory, while readers wait for them.
    made: i32,
    parent: i32,
    /// Whether the disk Worker has something to save.
    pub is_for_disk: bool,
}
impl Change {
    /// Takes the lock, or answers nothing as `Held::take` does.
    #[inline(always)]
    pub fn begin(worker: u32) -> Option<Change> {
        let held = Held::take(worker)?;
        Some(Change {
            held,
            notes: Notes::none(),
            made: 0,
            parent: 0,
            is_for_disk: false,
        })
    }
    /// For parts of the change that are written down word by word. Not between `note` and `mark`.
    #[inline(always)]
    pub fn changes(&self) -> Locked<'_> {
        self.held.changes()
    }
    #[inline(always)]
    pub fn note(&mut self, at: At) {
        self.notes.note(at);
    }
    #[inline(always)]
    pub fn note_long(&mut self, at: At) {
        self.notes.note_long(at);
    }
    #[inline(always)]
    pub fn mark(&self) {
        self.notes.mark();
    }
    /// Lets readers of names, of a new inode and of its directory wait from here on. This marks all notes.
    #[inline(always)]
    pub fn open(&mut self, made: i32, parent: i32) {
        self.made = made;
        self.parent = parent;
        let (names, own, directory) = sequences(made, parent);
        self.note(names);
        self.note(own);
        self.note(directory);
        self.mark();
        put(own, get(own).wrapping_add(1));
        put(directory, get(directory).wrapping_add(1));
        // On ARM a plain store may move above an atomic one, but not above the atomic load behind it.
        store(names, get(names).wrapping_add(1));
        load(names);
    }

    /// The change is done, and readers may see it.
    #[inline(always)]
    pub fn finish(self) {
        if self.is_for_disk {
            // While it can still be undone: one change too many does no harm, and one that was not counted would.
            put(
                head(head::CHANGES),
                get(head(head::CHANGES)).wrapping_add(1),
            );
        }
        if self.made != 0 {
            self.let_readers_in();
        }
        self.held.changes().savepoint();
        if self.is_for_disk {
            tell_disk();
        }
        self.held.release();
    }
    #[inline(always)]
    fn let_readers_in(&self) {
        let (names, own, directory) = sequences(self.made, self.parent);
        // The mark comes before the first reader can see the change: whoever finds it from here on finishes it.
        self.notes.mark_done();
        put(own, get(own).wrapping_add(1));
        put(directory, get(directory).wrapping_add(1));
        store(names, get(names).wrapping_add(1));
    }
    /// It cannot be made, and nothing has changed.
    #[inline(always)]
    pub fn give_up(self) {
        self.held.give_up();
    }
}
#[inline(always)]
fn sequences(made: i32, parent: i32) -> (At, At, At) {
    (
        head(head::NAMES),
        inode_row(made) + inode::SEQ,
        inode_row(parent) + inode::SEQ,
    )
}
/// The disk Worker saves changes. Wake it if it sleeps, or if it waits for a quiet moment and too much has piled up.
#[inline(never)]
fn tell_disk() {
    let state = load(head(head::DISK_IDLE));
    let full = get(head(head::DIRTY_PAGE_COUNT)) > (at::page_count() / 4) as i32;
    if state != disk_state::IDLE && !(state == disk_state::GATHERING && full) {
        return;
    }
    if exchange(head(head::DISK_IDLE), state, disk_state::AWAKE) != state {
        return;
    }
    add(head(head::DISK_WAKE), 1);
    notify(head(head::DISK_WAKE), u32::MAX);
}
