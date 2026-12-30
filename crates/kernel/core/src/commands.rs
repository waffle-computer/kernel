//! What `/proc` tells about a process beyond its row: which file it runs, with which arguments, under which name, and since when.
//!
//! Everybody here has the lock for it. In TypeScript the one thread of a process writes this without, because nobody else does. So
//! whoever reads it looks at the sequence word before and after, also with the lock.
use ground::bytes::Bytes;
use ground::ids::Slot;
use ground::lock::Locked;
use ground::tables::area::Area;
use ground::tables::processes::Command;

/// 15 bytes at most, and zeros after them.
#[derive(Clone, Copy)]
pub struct Name(pub u64, pub u64);
impl Name {
    /// From up to 16 bytes, of which the last doesn't count.
    #[inline(always)]
    pub fn cut(first: u64, last: u64) -> Name {
        const LAST: u64 = u64::MAX >> u8::BITS;
        Name(first, last & LAST)
    }
}

/// What `read` finds in the row while nobody changes it. A Worker that was ended in the middle left it as if somebody did, so after
/// some tries it counts as it is. `read` may run several times, and only what it does last counts.
#[inline(always)]
pub fn steady<T>(area: &Area, slot: Slot, read: impl Fn(&'static Command) -> T) -> T {
    const TRIES: u32 = 100;
    let row = slot.command();
    for _ in 0..TRIES {
        let seq = row.seq().load();
        let found = read(row);
        area.fence().settle_loads();
        if seq & 1 == 0 && row.seq().load() == seq {
            return found;
        }
    }
    read(row)
}
#[inline(always)]
pub fn name_of(area: &Area, slot: Slot) -> Name {
    steady(area, slot, |row| {
        let [first, last] = row.name();
        Name(first.get() as u64, last.get() as u64)
    })
}
/// Puts the path of the program at the start of `to`. How long it is, or 0 when the process runs none.
#[inline(always)]
pub fn copy_path(area: &Area, slot: Slot, to: &Bytes) -> u32 {
    steady(area, slot, |row| {
        let path = row.path();
        to.take(path);
        path.len()
    })
}

/// Another name. The process says so itself, in any of its threads.
#[inline(always)]
pub fn rename(me: Locked, slot: Slot, name: Name) {
    let row = slot.command();
    let seq = row.seq();
    // Readers without the lock see an odd number from before the first word of the name until after the last.
    me.set(seq, seq.get() | 1);
    me.confirm(seq);
    let [first, last] = row.name();
    me.set(first, name.0 as i64);
    me.set(last, name.1 as i64);
    me.confirm(seq);
    me.set(seq, seq.get().wrapping_add(1));
}
