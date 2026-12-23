//! One change to the tables: the lock, and the list of what it overwrote. Lock and list are the ones that TypeScript uses, so
//! whoever finds a dead Worker's change half done undoes it, whichever language began it.
use crate::at;
use crate::host;
use crate::layout::{disk_state, global, head, inode, store};
use crate::locked::Locked;
use crate::path::inode_row;
use crate::table::*;

const SPINS: u32 = 200;
pub const ENTRY_BYTES: u32 = 8;
/// A word of the store's head. The sum never goes round, and knowing that lets the engine add the offset for nothing.
#[inline(always)]
pub fn head(field: u32) -> At {
    unsafe { at::head().unchecked_add(field) }
}

/// A call looks at everything first. Then it notes every word that others rely on, marks the notes, and writes. Nothing fails
/// after the first mark, so only a call that was cut short is ever undone, and TypeScript does that.
pub struct Change {
    noted: u32,
    /// The new inode and its directory, while readers wait for them.
    made: i32,
    parent: i32,
    /// Whether the disk Worker has something to save.
    pub is_for_disk: bool,
}
impl Change {
    /// Take the lock. Nothing when that takes long, when an earlier call of this Worker was cut off, or when it was told to stop:
    /// the way through TypeScript waits, repairs and leaves.
    #[inline(always)]
    pub fn begin(worker: u32) -> Option<Change> {
        if lock(worker) { Some(Change::new()) } else { None }
    }
    #[inline(always)]
    fn new() -> Change {
        Change { noted: 0, made: 0, parent: 0, is_for_disk: false }
    }
    /// More of a change that began step by step.
    #[inline(always)]
    pub fn after(_: Locked) -> Change {
        Change { noted: get(head(head::UNDO)) as u32, ..Change::new() }
    }

    /// Write down what a word is now.
    #[inline(always)]
    pub fn note(&mut self, at: At) {
        let entry = at::undo() + self.noted * ENTRY_BYTES;
        put(entry, (at >> 2) as i32);
        put(entry + 4, get(at));
        self.noted += 1;
    }
    /// Both halves of a time.
    #[inline(always)]
    pub fn note_long(&mut self, at: At) {
        self.note(at);
        self.note(at + 4);
    }
    /// From here on, whoever finds this change cut short puts all noted words back.
    ///
    /// Only the end of this Worker makes others look at the list, and then everything it stored is there. So all that counts is
    /// that engines keep plain stores in the order they have here, and leave none out. TypeScript's version relies on it too.
    #[inline(always)]
    pub fn mark(&self) {
        put(head(head::UNDO), self.noted as i32);
    }
    /// Let readers of names, of a new inode and of its directory wait from here on. This marks all notes.
    #[inline(always)]
    pub fn open(&mut self, made: i32, parent: i32) {
        self.made = made;
        self.parent = parent;
        let (names, own, directory) = sequences(made, parent);
        self.note(names);
        self.note(own);
        self.note(directory);
        self.mark();
        put(own, get(own) + 1);
        put(directory, get(directory) + 1);
        // On ARM a plain store may move above an atomic one, but not above the atomic load behind it.
        crate::table::store(names, get(names) + 1);
        load(names);
    }

    /// The change is done, and readers may see it.
    #[inline(always)]
    pub fn finish(self) {
        if self.is_for_disk {
            // While it can still be undone: one change too many does no harm, and one that was not counted would.
            put(head(head::CHANGES), get(head(head::CHANGES)).wrapping_add(1));
        }
        if self.made != 0 {
            self.let_readers_in();
        }
        // The load looks useless, but without one between `mark` and here an engine may leave out what `mark` stored, because it
        // is overwritten and this thread never reads it.
        if get(head(head::UNDO)) != 0 {
            put(head(head::UNDO), 0);
        }
        if self.is_for_disk {
            tell_disk();
        }
        unlock();
    }
    #[inline(always)]
    fn let_readers_in(&self) {
        let (names, own, directory) = sequences(self.made, self.parent);
        // The mark comes before the first reader can see the change: whoever finds it from here on finishes it.
        crate::table::store(head(head::UNDO), -(self.noted as i32));
        load(head(head::UNDO));
        put(own, get(own) + 1);
        put(directory, get(directory) + 1);
        crate::table::store(names, get(names) + 1);
    }
    /// Nothing was changed.
    #[inline(always)]
    pub fn give_up(self) {
        unlock();
    }
}
#[inline(always)]
fn sequences(made: i32, parent: i32) -> (At, At, At) {
    (head(head::NAMES), inode_row(made) + inode::SEQ, inode_row(parent) + inode::SEQ)
}

/// Take the lock, or answer false as `Change::begin` says.
#[inline(always)]
pub fn lock(worker: u32) -> bool {
    let owner = worker as i32 + 1;
    if exchange(head(head::LOCK), 0, owner) != 0 && !spin(owner) {
        return false;
    }
    if get(head(head::RETIRED) + owner as u32 * 4) != 0 {
        release_for(owner);
        return false;
    }
    true
}
#[inline(never)]
fn spin(owner: i32) -> bool {
    if load(head(head::LOCK)) & store::LOCK_OWNER == owner {
        return false;
    }
    for _ in 0..SPINS {
        if load(head(head::LOCK)) == 0 && exchange(head(head::LOCK), 0, owner) == 0 {
            return true;
        }
    }
    false
}
/// This Worker was told to stop. Somebody may have taken the lock from it already, and then it is theirs.
#[cold]
#[inline(never)]
fn release_for(owner: i32) {
    loop {
        let seen = load(head(head::LOCK));
        if seen & store::LOCK_OWNER != owner {
            return;
        }
        // It fails when somebody has just noted in the same word that they wait. The lock is still this Worker's then.
        if exchange(head(head::LOCK), seen, 0) == seen {
            break;
        }
    }
    notify(head(head::LOCK), 1);
}
/// The page leaves a note when it finds the lock taken, and whoever had it looks after giving it back.
#[inline(always)]
pub fn unlock() {
    if swap(head(head::LOCK), 0) & store::LOCK_WAITERS != 0 {
        notify(head(head::LOCK), 1);
    }
    if load(global::NOTES) != 0 {
        host::notes();
    }
}
/// The disk Worker saves changes. Wake it if it sleeps, or if it waits for a quiet moment and too much has piled up.
#[inline(never)]
fn tell_disk() {
    let state = load(head(head::DISK_IDLE));
    let full = get(head(head::DIRTY_PAGE_COUNT)) > (at::page_count() >> 2) as i32;
    if state != disk_state::IDLE && !(state == disk_state::GATHERING && full) {
        return;
    }
    if exchange(head(head::DISK_IDLE), state, disk_state::AWAKE) != state {
        return;
    }
    add(head(head::DISK_WAKE), 1);
    notify(head(head::DISK_WAKE), u32::MAX);
}
