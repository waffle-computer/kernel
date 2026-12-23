//! A longer change, made step by step: each word is written down right before it changes. The lock is held. How much is
//! written down is in the tables only, so this is one register, and functions may pass it on and call each other.
use crate::area::Area;
use crate::at;
use crate::calls::process_row;
use crate::change::{ENTRY_BYTES, head, lock, unlock};
use crate::host;
use crate::layout::{global, head, kernel, proc, store, worker};
use crate::table::*;

const WORD: u32 = 4;
const SYSTEM: u32 = kernel::MASK_WORDS as u32 * WORD;
const WORKERS: At = kernel::WORKER_BASE as u32 * WORD;

#[derive(Clone, Copy)]
pub struct Locked {
    pub worker: u32,
}
impl Locked {
    /// Take the lock, or nothing as `Change::begin` says.
    #[inline(always)]
    pub fn begin(worker: u32) -> Option<Locked> {
        if lock(worker) { Some(Locked { worker }) } else { None }
    }
    /// Change a word that others may already rely on.
    #[inline(always)]
    pub fn set(self, at: At, value: i32) {
        let noted = get(head(head::UNDO));
        if noted == store::UNDO_PAIRS {
            too_large();
        }
        let entry = at::undo() + noted as u32 * ENTRY_BYTES;
        put(entry, (at >> 2) as i32);
        put(entry + WORD, get(at));
        put(head(head::UNDO), noted + 1);
        put(at, value);
    }
    #[inline(always)]
    pub fn add(self, at: At, more: i32) {
        self.set(at, get(at).wrapping_add(more));
    }
    /// The tables are whole here, so what came before need not be undone. The lock stays held.
    #[inline(always)]
    pub fn savepoint(self) {
        if get(head(head::UNDO)) != 0 {
            put(head(head::UNDO), 0);
        }
    }
    /// Take back everything since the last savepoint.
    #[inline(never)]
    pub fn undo(self) {
        let mut noted = get(head(head::UNDO)) as u32;
        while noted > 0 {
            noted -= 1;
            let entry = at::undo() + noted * ENTRY_BYTES;
            put(get(entry) as u32 * WORD, get(entry + WORD));
        }
        put(head(head::UNDO), 0);
    }
    /// Wake a process or thread when the lock is given back.
    #[inline(always)]
    pub fn wake(self, slot: i32) {
        let word = Area::of(self.worker).wakes() + (slot as u32 >> 5) * WORD;
        put(word, get(word) | 1 << (slot & 31));
    }
    /// The same for whoever waits until the system is over, or somebody leaves.
    #[inline(always)]
    pub fn wake_system(self) {
        put(Area::of(self.worker).wakes() + SYSTEM, 1);
    }
    /// The change is done. What it leaves to do follows the unlock. If this Worker ends before that, whoever buries it wakes everybody.
    #[inline(always)]
    pub fn finish(self) {
        self.savepoint();
        unlock();
        self.flush();
    }
    /// Nothing was changed.
    #[inline(always)]
    pub fn give_up(self) {
        unlock();
    }
    fn flush(self) {
        let wakes = Area::of(self.worker).wakes();
        for part in 0..at::mask_words() {
            let mut mask = get(wakes + part * WORD);
            if mask == 0 {
                continue;
            }
            put(wakes + part * WORD, 0);
            while mask != 0 {
                self.wake_now((part * 32 + mask.trailing_zeros()) as i32);
                mask &= mask - 1;
            }
        }
        if get(wakes + SYSTEM) != 0 {
            put(wakes + SYSTEM, 0);
            add(global::OVER_WAKE, 1);
            notify(global::OVER_WAKE, u32::MAX);
        }
    }
    /// A process sees that its wake word moved, and the Worker where it lives sleeps on one word for all its processes.
    fn wake_now(self, slot: i32) {
        let row = process_row(slot as u32);
        add(row + proc::WAKE, 1);
        let lives = load(row + proc::WORKER);
        if lives >= kernel::MAX_WORKERS {
            return notify(row + proc::WAKE, u32::MAX);
        }
        if lives == self.worker as i32 {
            return host::woken(slot);
        }
        if lives == kernel::NONE {
            return;
        }
        let there = worker_row(lives);
        or(there + worker::WOKEN + (slot as u32 >> 5) * WORD, 1 << (slot & 31));
        add(there + worker::WAKE, 1);
        notify(there + worker::WAKE, u32::MAX);
    }
}
#[inline(always)]
pub fn worker_row(number: i32) -> At {
    WORKERS + (number as u32 & (kernel::MAX_WORKERS as u32 - 1)) * worker::WORDS
}
/// A trap. The next call of this Worker takes the change back.
#[cold]
#[inline(never)]
fn too_large() -> ! {
    core::arch::wasm32::unreachable()
}
