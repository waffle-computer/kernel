//! The lock on the tables, and what can be done while it is taken. It is the one that TypeScript uses.
//!
//! Whoever takes it gets a [`Held`], which cannot be copied and has to be given back with `finish` or `give_up`. Dropping it
//! any other way calls an import that nobody offers. The compiler leaves that call out where it cannot happen, so it is only in
//! the module when some path forgets the lock, and then the build refuses the module.
use crate::area::Area;
use crate::at;
use crate::host;
use crate::layout::{global, head, kernel, proc, store, worker};
use crate::rows::{head, process_row, worker_row};
use crate::table::*;
use crate::undo::{Notes, settle, undo};
use core::marker::PhantomData;
use core::mem::forget;

const WORD: u32 = 4;
const SPINS: u32 = 200;

/// The lock is this Worker's.
#[must_use]
pub struct Held {
    worker: u32,
}
impl Held {
    /// Takes the lock, or answers nothing when that takes long, when an earlier call of this Worker was cut off, or when it was
    /// told to stop. The call answers `Answer::BUSY` then: JavaScript waits, repairs or leaves.
    #[inline(always)]
    pub fn take(worker: u32) -> Option<Held> {
        if take(worker) {
            Some(Held { worker })
        } else {
            None
        }
    }
    /// Takes the lock from the Worker `gone`, which is proven stopped, and puts right what it left half done. Also answers what
    /// `settle` did. Nothing when that Worker doesn't have the lock, or no longer: one that was told to stop may have won it
    /// once more, and whoever waits may take it from there at any moment. What the list says is theirs then. So the swap comes
    /// first, and only who wins it gets to the list. There is no other way to `settle`.
    #[inline(always)]
    pub fn take_over(worker: u32, gone: u32) -> Option<(Held, i32)> {
        // Somebody may be asleep on the lock, and this makes sure that they are woken.
        let mine = owner_word(worker, life(worker)) | store::LOCK_WAITERS;
        if !replace(store::LOCK_NUMBER, number(gone), mine) {
            return None;
        }
        // For tests TypeScript notes who changes something under the lock. The Worker that is gone doesn't any more.
        store(head(head::AT_WORK), 0);
        Some((Held { worker }, settle()))
    }
    /// What functions get that change something while the lock is taken. They cannot give it back.
    #[inline(always)]
    pub fn changes(&self) -> Locked<'_> {
        Locked {
            worker: self.worker,
            held: PhantomData,
        }
    }
    /// The change is done, and what it leaves to do follows.
    #[inline(always)]
    pub fn finish(self) {
        self.changes().savepoint();
        self.release();
    }
    /// The change failed. What it has written down since the last savepoint is taken back.
    #[inline(always)]
    pub fn give_up(self) {
        if get(head(head::UNDO)) != 0 {
            undo();
        }
        self.release();
    }
    #[inline(always)]
    pub(crate) fn release(self) {
        let worker = self.worker;
        forget(self);
        unlock();
        if get(Area::of(worker).any()) != 0 {
            wake_all(worker);
        }
    }
}
#[link(wasm_import_module = "refused")]
unsafe extern "C" {
    #[link_name = "the lock is not given back"]
    fn forgotten();
}
impl Drop for Held {
    #[inline(always)]
    fn drop(&mut self) {
        unsafe { forgotten() }
    }
}

/// Changes to the tables, each written down right before it is made. How much is written down is in the tables only, so this is
/// one register, and functions may pass it on. It is worth something only as long as somebody has the lock.
#[derive(Clone, Copy)]
pub struct Locked<'held> {
    pub worker: u32,
    held: PhantomData<&'held Held>,
}
impl Locked<'_> {
    /// Change a word that others may already rely on.
    #[inline(always)]
    pub fn set(self, at: At, value: i32) {
        let mut notes = Notes::so_far();
        notes.note(at);
        notes.mark();
        put(at, value);
    }
    #[inline(always)]
    pub fn add(self, at: At, more: i32) {
        self.set(at, get(at).wrapping_add(more));
    }
    /// The tables are whole here, so what came before need not be undone. The lock stays taken.
    #[inline(always)]
    pub fn savepoint(self) {
        // The load looks useless. But without one after the last mark an engine may leave that mark out, because it is written
        // over here and this thread never reads it.
        if get(head(head::UNDO)) != 0 {
            put(head(head::UNDO), 0);
        }
    }
    /// Wake a process or thread when the lock is given back.
    #[inline(always)]
    pub fn wake(self, slot: i32) {
        let area = Area::of(self.worker);
        let word = area.wakes() + (slot as u32 >> 5) * WORD;
        put(word, get(word) | 1 << (slot & 31));
        put(area.any(), 1);
    }
    /// The same for whoever waits until the system is over, or somebody leaves.
    #[inline(always)]
    pub fn wake_system(self) {
        let area = Area::of(self.worker);
        put(area.wakes_system(), 1);
        put(area.any(), 1);
    }
}

// Waking

/// The lock is free. Each mark goes after its wake, and the one that says that there are any goes last. JavaScript hears of
/// some, and a full stack may cut that short: then the marks are still there, and the next call that gives the lock back makes up
/// for it. To wake somebody twice does no harm. If this Worker ends before it is through, whoever buries it wakes everybody.
#[inline(never)]
fn wake_all(worker: u32) {
    let area = Area::of(worker);
    for part in 0..at::mask_words() {
        let word = area.wakes() + part * WORD;
        while get(word) != 0 {
            let bit = get(word).trailing_zeros();
            wake_now(worker, (part * 32 + bit) as i32);
            put(word, get(word) & !(1 << bit));
        }
    }
    if get(area.wakes_system()) != 0 {
        add(global::OVER_WAKE, 1);
        notify(global::OVER_WAKE, u32::MAX);
        put(area.wakes_system(), 0);
    }
    put(area.any(), 0);
}
/// A process sees that its wake word moved, and the Worker where it lives sleeps on one word for all its processes.
#[inline(always)]
fn wake_now(own: u32, slot: i32) {
    let row = process_row(slot);
    add(row + proc::WAKE, 1);
    let lives = load(row + proc::WORKER);
    if lives >= kernel::MAX_WORKERS {
        return notify(row + proc::WAKE, u32::MAX);
    }
    if lives == own as i32 {
        return host::woken(slot);
    }
    if lives == kernel::NONE {
        return;
    }
    let there = worker_row(lives);
    or(
        there + worker::WOKEN + (slot as u32 >> 5) * WORD,
        1 << (slot & 31),
    );
    add(there + worker::WAKE, 1);
    notify(there + worker::WAKE, u32::MAX);
}

// The lock itself

/// The lock counts Workers from 1, because 0 means that nobody has it.
#[inline(always)]
fn number(worker: u32) -> i32 {
    worker as i32 + 1
}
/// How often this number was given to another Worker, and whether the one that has it now was told to stop. The count doesn't
/// change as long as a Worker runs, so its own calls may read it again each time.
#[inline(always)]
fn life(worker: u32) -> i32 {
    get(head(head::RETIRED) + number(worker) as u32 * WORD)
}
/// What the lock says when this Worker has it, as `ownerWord` in TypeScript. The next one with the same number has another word.
/// So who has looked at the lock and swaps later doesn't take it from that one by mistake.
#[inline(always)]
fn owner_word(worker: u32, life: i32) -> i32 {
    let turns = (life as u32 >> 1).wrapping_mul(store::LOCK_NUMBER as u32 + 1);
    (turns as i32 | number(worker)) & store::LOCK_OWNER
}
#[inline(always)]
fn take(worker: u32) -> bool {
    let mine = owner_word(worker, life(worker));
    if exchange(head(head::LOCK), 0, mine) != 0 && !spin(mine) {
        return false;
    }
    // Not before it has the lock: whoever tells it to stop has the lock at that moment.
    if life(worker) & store::IS_RETIRED != 0 {
        release_for(mine);
        return false;
    }
    true
}
#[inline(never)]
fn spin(mine: i32) -> bool {
    if load(head(head::LOCK)) & store::LOCK_OWNER == mine {
        return false;
    }
    for _ in 0..SPINS {
        if load(head(head::LOCK)) == 0 && exchange(head(head::LOCK), 0, mine) == 0 {
            return true;
        }
    }
    false
}
/// This Worker was told to stop. Somebody may have taken the lock from it already, and then it is theirs.
#[cold]
#[inline(never)]
fn release_for(mine: i32) {
    if replace(store::LOCK_OWNER, mine, 0) {
        notify(head(head::LOCK), 1);
    }
}
/// Puts `word` in place of whatever says that the lock is `owner`'s, unless it is somebody else's by then. `part` says whether
/// `owner` is a whole word or only a number. A number does for somebody who is gone, because nobody gets it before that Worker
/// is cleared away.
#[inline(always)]
fn replace(part: i32, owner: i32, word: i32) -> bool {
    loop {
        let seen = load(head(head::LOCK));
        if seen & part != owner {
            return false;
        }
        // It fails when somebody has just noted in the same word that they wait. The lock is still the owner's then.
        if exchange(head(head::LOCK), seen, word) == seen {
            return true;
        }
    }
}
/// The page leaves a note when it finds the lock taken, and whoever had it looks after giving it back.
#[inline(always)]
fn unlock() {
    if swap(head(head::LOCK), 0) & store::LOCK_WAITERS != 0 {
        notify(head(head::LOCK), 1);
    }
    if load(global::NOTES) != 0 {
        host::notes();
    }
}
/// Whether anybody has the lock.
#[inline(always)]
pub fn is_taken() -> bool {
    load(head(head::LOCK)) != 0
}
