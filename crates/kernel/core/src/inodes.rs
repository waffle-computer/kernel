//! What every change of a file does to its inode: its times, and that the disk Worker has to save it.
use abi::Refusal;
use abi::layout::{Errno, store};
use ground::edit::Edit;
use ground::lock::Quiet;
use ground::tables::store::head;
use ground::word::{Named, Word};

/// The time that programs are told, and the one that no other change has. The same, unless the clock was put back.
#[derive(Clone, Copy)]
pub struct Times {
    pub now: i64,
    pub latest: i64,
}
impl Times {
    /// Takes the time for a change. `ms` is what the clock said just before. Each time is later than all before it in this volume,
    /// if only by a nanosecond. It is not undone: nobody minds a time that was not used.
    #[inline(always)]
    pub fn take(_: Quiet, ms: f64) -> Times {
        const NS_PER_MS: i64 = 1_000_000;
        let clock = ms as i64 * NS_PER_MS;
        let last = head().latest().get();
        let latest = if clock > last { clock } else { last + 1 };
        // Many changes in one millisecond keep their order in what programs see. A clock that was put back shows.
        let is_put_back = (last >> 32) - (clock >> 32) > 1;
        head().latest().put(latest);
        Times {
            now: if is_put_back { clock } else { latest },
            latest,
        }
    }
}

/// Whether the disk has the files of this volume.
#[inline(always)]
pub fn is_kept(volume: i32) -> bool {
    volume == store::FIRST_VOLUME && head().is_durable().get()
}
/// The disk has no room for more than what is unsaved now, and that is where files of this volume are.
#[inline(always)]
pub fn lacks_room(volume: i32) -> bool {
    head().is_full().load() && volume == store::FIRST_VOLUME
}
/// What a call says that finds no free page or row. The disk Worker may make room, and TypeScript asks it for that.
#[inline(always)]
pub fn no_room() -> Refusal {
    if head().is_durable().get() {
        Refusal::NotHere
    } else {
        Errno::ENOSPC.into()
    }
}
/// Tells the disk Worker to save a row, whose list `list` is. Only what is in its volume.
#[inline(always)]
pub fn dirty<Id: Named>(edit: Edit, is_kept: bool, link: &Word<i32>, list: &Word<i32>, id: Id) {
    if !is_kept {
        return;
    }
    edit.is_for_disk();
    if link.is(0) {
        edit.set(link, list.get());
        edit.set(list, id.word());
    }
}
