//! One change to the tables: the lock, and the list of what it overwrote. Lock and list are the ones that TypeScript uses, so
//! whoever finds a dead Worker's change half done undoes it, whichever language began it.
use crate::layout::{disk_state, head, inode, store};
use crate::table::*;

const SPINS: u32 = 200;
const OWNER: i32 = store::LOCK_OWNER as i32;
const WAITERS: i32 = store::LOCK_WAITERS as i32;
const ENTRY_BYTES: u32 = 8;
#[inline(always)]
pub const fn head(field: u32) -> At {
    store::START + field
}

/// Called before every store to a shared word in the build for tests. The Worker may stop there for good, and any answer but
/// 0 makes this module trap, as a bug in it would.
#[inline(always)]
fn step() {
    #[cfg(feature = "checked")]
    {
        #[link(wasm_import_module = "test")]
        unsafe extern "C" {
            fn step() -> i32;
        }
        if unsafe { step() } != 0 {
            core::arch::wasm32::unreachable();
        }
    }
}

pub struct Change {
    count: u32,
    /// Whether readers have to be let in again at the end.
    opened: bool,
    /// Whether the disk Worker has something to save.
    pub is_for_disk: bool,
}
impl Change {
    /// Take the lock. Nothing when that takes long, when an earlier call of this Worker was cut off, or when it was told to stop:
    /// the way through TypeScript waits, repairs and leaves.
    #[inline(always)]
    pub fn begin(worker: u32) -> Option<Change> {
        let owner = worker as i32 + 1;
        step();
        if exchange(head(head::LOCK), 0, owner) != 0 && !Change::spin(owner) {
            return None;
        }
        step();
        if get(head(head::RETIRED) + owner as u32 * 4) != 0 {
            unlock();
            return None;
        }
        Some(Change { count: 0, opened: false, is_for_disk: false })
    }
    #[inline(never)]
    fn spin(owner: i32) -> bool {
        if load(head(head::LOCK)) & OWNER == owner {
            return false;
        }
        for _ in 0..SPINS {
            if load(head(head::LOCK)) == 0 && exchange(head(head::LOCK), 0, owner) == 0 {
                return true;
            }
        }
        false
    }

    /// Change a word that others rely on. What it was goes to the list first.
    #[inline(always)]
    pub fn set(&mut self, at: At, value: i32) {
        let entry = store::UNDO + self.count * ENTRY_BYTES;
        put(entry, (at >> 2) as i32);
        put(entry + 4, get(at));
        self.count += 1;
        step();
        put(head(head::UNDO), self.count as i32);
        step();
        put(at, value);
        step();
    }
    #[inline(always)]
    pub fn set_float(&mut self, at: At, value: f64) {
        let bits = value.to_bits();
        self.set(at, bits as i32);
        self.set(at + 4, (bits >> 32) as i32);
    }
    #[inline(always)]
    pub fn add(&mut self, at: At, by: i32) {
        self.set(at, get(at) + by);
    }
    /// Let readers wait from here on: the sequence word at `at` becomes odd.
    #[inline(always)]
    pub fn open(&mut self, at: At) {
        let before = get(at);
        if before & 1 != 0 {
            return;
        }
        self.opened = true;
        self.set(at, before + 1);
        // On ARM a plain store may move above an atomic one, but not above the atomic load behind it.
        crate::table::store(at, before + 1);
        load(at);
    }

    /// The change is done, and readers may see it.
    #[inline(always)]
    pub fn finish(self) {
        if self.opened {
            Change::close_sequences(self.count);
        }
        put(head(head::UNDO), 0);
        step();
        if self.is_for_disk {
            tell_disk();
        }
        unlock();
    }
    #[inline(never)]
    fn close_sequences(count: u32) {
        // The mark comes before the first reader can see the change: whoever finds it from here on finishes it.
        crate::table::store(head(head::UNDO), -(count as i32));
        step();
        for index in 0..count {
            let at = (get(store::UNDO + index * ENTRY_BYTES) as u32) << 2;
            if is_sequence(at) && get(at) & 1 != 0 {
                crate::table::store(at, get(at) + 1);
                step();
            }
        }
    }
    /// Put everything back, newest first. Sequence words move on instead, so that no reader takes what it saw for whole.
    #[inline(always)]
    pub fn abandon(self) {
        if self.count > 0 {
            Change::undo(self.count);
        }
        unlock();
    }
    #[inline(never)]
    fn undo(count: u32) {
        for index in (0..count).rev() {
            let entry = store::UNDO + index * ENTRY_BYTES;
            let at = (get(entry) as u32) << 2;
            let old = get(entry + 4);
            crate::table::store(at, if is_sequence(at) { old + 2 } else { old });
            step();
        }
        crate::table::store(head(head::UNDO), 0);
    }
}

#[inline(always)]
fn unlock() {
    step();
    if swap(head(head::LOCK), 0) & WAITERS != 0 {
        notify(head(head::LOCK), 1);
    }
    step();
}
fn is_sequence(at: At) -> bool {
    if at == head(head::NAMES) || at == head(head::MOVED) {
        return true;
    }
    at >= store::INODES && at < store::DENTRIES && (at - store::INODES) % inode::WORDS == inode::SEQ
}
/// The disk Worker saves changes. Wake it if it sleeps, or if it waits for a quiet moment and too much has piled up.
#[inline(never)]
fn tell_disk() {
    put(head(head::CHANGES), get(head(head::CHANGES)).wrapping_add(1));
    let state = load(head(head::DISK_IDLE));
    let full = get(head(head::DIRTY_PAGE_COUNT)) > get(head(head::PAGES)) >> 2;
    if state != disk_state::IDLE && !(state == disk_state::GATHERING && full) {
        return;
    }
    if exchange(head(head::DISK_IDLE), state, disk_state::AWAKE) != state {
        return;
    }
    add(head(head::DISK_WAKE), 1);
    notify(head(head::DISK_WAKE), u32::MAX);
}
