//! What a listing shows of a directory with a table, for the disk Worker, which goes through the names that the tree has. The tree lacks
//! what has changed since the last save, and only memory knows where a volume is mounted. So each name is asked for here, and the new
//! ones come from here too.
use super::away::table_of;
use super::cache::inode_at;
use super::{Done, begin};
use crate::listing::{Shown, put_entry};
use abi::layout::{dentry_flag, listed_as, listed_name};
use abi::{Answer, Refusal};
use ground::ids::{EntryId, InodeId};
use ground::lock;
use ground::tables::store::{Entry, bucket};
use ground::word::Named;

const SAVED: Shown = Shown::in_place_of_file(listed_as::SAVED);
const LEFT_OUT: Shown = Shown::in_place_of_file(listed_as::LEFT_OUT);

/// The next `count` names that the tree has in this directory are on the stage, by hash and cookie. What a listing shows of each is there
/// afterwards, see `LISTED_NAME`. Answers 0 when the directory has no table any more. Then all of it is in memory, or nothing is.
#[unsafe(no_mangle)]
pub extern "C" fn which_are_listed(caller: u32, inode: i32, file: u32, count: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let stage = me.area().disk_stage();
    let directory = inode_at(inode);
    lock::with(&mut outside, me, |locked| {
        let Some(table) = table_of(locked, directory, file) else {
            return Ok::<_, Refusal>(false);
        };
        for name in 0..count {
            let name = stage.part(name * listed_name::WORDS, listed_name::WORDS);
            let hash = name.word(listed_name::HASH);
            let cookie = name.word(listed_name::COOKIE) as i32;
            let shown = match named_here(directory, hash, cookie) {
                Some(entry) => Shown::of(entry).unwrap_or(LEFT_OUT),
                None if table.has(hash, cookie) => SAVED,
                None => LEFT_OUT,
            };
            name.put_word(listed_name::FILE, shown.file as u32);
            name.put_word(listed_name::TYPE, shown.kind as u32);
        }
        Ok(true)
    })
    .into()
}
/// The row of this name, when it is in memory. One that was removed is in no list any more, and one with the same text that was made
/// since has another cookie.
#[inline(always)]
fn named_here(directory: InodeId, hash: u32, cookie: i32) -> Option<&'static Entry> {
    let mut next = bucket(directory, hash).get();
    while let Some(entry) = next {
        let row = entry.row();
        if row.cookie().is(cookie) && row.parent().is(Some(directory)) {
            return Some(row);
        }
        next = row.bucket_next().get();
    }
    None
}

/// Puts the names of this directory that are in memory and behind `cookie` onto the stage, as `list` gives them out. It looks at `most` of
/// its names, and begins behind the one in the row `from`, if that still has the cookie `seen`, or with the first one when both are 0. When
/// that one is gone by now, it begins with the first one too, but looks at all in one go: the next one could be gone again each time. It
/// stops once these are more than `room` bytes. Answers how many there are, and in `NamesLooked` how far it has come. Without a table it
/// says that it has looked at all of them.
///
/// Every new name is behind all others, and has a larger cookie. So the names that the tree lacks are in order.
#[unsafe(no_mangle)]
pub extern "C" fn names_behind(
    caller: u32,
    inode: i32,
    file: u32,
    cookie: i32,
    from: i32,
    seen: i32,
    room: u32,
    most: u32,
) -> Answer {
    let (me, mut outside) = begin(caller);
    let (stage, looked) = (me.area().disk_stage(), me.area().names_looked());
    let directory = inode_at(inode);
    lock::with(&mut outside, me, |locked| {
        looked.is_over().put(true);
        if table_of(locked, directory, file).is_none() {
            return Ok::<_, Refusal>(Done(0));
        }
        let from =
            EntryId::from_word(from).filter(|from| is_still_named(from.row(), directory, seen));
        let (mut next, most) = match from {
            Some(from) => (from.row().next().get(), most),
            None if seen == 0 => (directory.row().first().get(), most),
            None => (directory.row().first().get(), u32::MAX),
        };
        let (mut bytes, mut count) = (0, 0);
        while let Some(entry) = next {
            let row = entry.row();
            let shown = Shown::of(row).filter(|_| row.cookie().get() > cookie);
            if let Some(shown) = shown {
                bytes += put_entry(stage, bytes, row, shown);
            }
            looked.entry().put(Some(entry));
            looked.cookie().put(row.cookie().get());
            next = row.next().get();
            count += 1;
            if bytes > room || count == most {
                break;
            }
        }
        looked.is_over().put(next.is_none());
        Ok(Done(bytes))
    })
    .into()
}
/// Its row may have another name by now.
#[inline(always)]
pub(super) fn is_still_named(row: &Entry, directory: InodeId, cookie: i32) -> bool {
    row.parent().is(Some(directory))
        && row.length().get() & dentry_flag::GONE as u32 == 0
        && row.cookie().is(cookie)
}
