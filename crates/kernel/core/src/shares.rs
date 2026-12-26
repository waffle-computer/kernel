//! How much of a table files in memory may take. Nobody can take their rows from them, while what the disk has can always leave
//! memory. So beside a saved volume, all volumes in memory together get only a part of the rows, and find `ENOSPC` after that.
//! Without a disk all files are in memory, and there is no limit.
use crate::inodes::has_disk_worker;
use abi::layout::store;
use ground::edit::Edit;
use ground::free::Listed;
use ground::ids::{EntryId, InodeId};
use ground::tables::store::head;
use ground::word::Word;

/// Ids of a table where the rows of files in memory are counted.
pub trait Shared: Listed {
    /// How many rows they have, whether there is a limit or not.
    fn in_memory() -> &'static Word<i32>;
}
impl Shared for InodeId {
    #[inline(always)]
    fn in_memory() -> &'static Word<i32> {
        head().memory_inodes()
    }
}
/// Names, and the texts of long names, of links and of where contents are.
impl Shared for EntryId {
    #[inline(always)]
    fn in_memory() -> &'static Word<i32> {
        head().memory_entries()
    }
}

/// Whether the files of this volume may have `more` rows, when `leaving` rows go in the same change.
#[inline(always)]
pub fn may_have<Id: Shared>(volume: i32, more: u32, leaving: u32) -> bool {
    if volume == store::FIRST_VOLUME || !has_disk_worker() {
        return true;
    }
    Id::in_memory().get() + more as i32 - leaving as i32 <= most_of::<Id>()
}
/// How many rows they may have beside a saved volume.
#[inline(always)]
pub fn most_of<Id: Shared>() -> i32 {
    (Id::count() / store::MEMORY_PARTS as u32) as i32
}
/// How many of those nobody has.
#[inline(always)]
pub fn left_of<Id: Shared>() -> i32 {
    most_of::<Id>() - Id::in_memory().get()
}
/// The files of this volume have so many more rows, or fewer. Only what is in memory counts.
#[inline(always)]
pub fn count_rows<Id: Shared>(edit: Edit, volume: i32, change: i32) {
    if volume != store::FIRST_VOLUME {
        edit.add(Id::in_memory(), change);
    }
}
