//! A save takes from memory what programs have changed since the last one: first the names and files, as records, and then the pages,
//! which it only marks. The file is written after that, without the lock.
//!
//! The records go over a stage that may be too small for them. So this is a change in parts, and programs go on between two of them.
//! In the end all three lists are empty at one moment, and the save has what was true then:
//! - Pages come last, and in the same stretch in which nothing else is left. A page that was taken before could be cut off in between,
//!   and the save would bring it back.
//! - Each part begins with the names again, and takes a file only when no name is left. A name that is gone says the row of its
//!   directory. If that one were taken first, its row could be another file's by the next part.
//! - After [`PARTS`] of them the lock is kept until the end. Otherwise programs that change files fast enough would keep it from
//!   coming.
//!
//! When one of the parts is cut off, what was taken is in no list and on no disk. So that is the end of the volume.
use super::away::lose_table;
use super::records::{Sheet, number_of};
use super::{Done, WORD, begin};
use crate::entries::free_entry;
use crate::names::free_inode;
use crate::pages::release_page;
use crate::renewals;
use abi::layout::{FileType, broken, dentry_flag, page_state, store};
use abi::{Answer, Refusal};
use ground::edit::{Edit, Part, edit_part};
use ground::ids::{EntryId, InodeId, Owner, PageId};
use ground::lock::{self, Outside};
use ground::tables::global;
use ground::tables::store::{Mode, head};
use ground::word::Named;

/// So many programs may interrupt. More than a full table needs, and all of them together still fit into one group of the log.
const PARTS: u32 = 10;
/// So many pages at once are written down before the change.
const PAGES_AT_ONCE: i32 = 64;

/// The next part of a save, where `part` is how many there were before. What it took is on the stage then, see `TakenPart`. Answers
/// whether there is more.
#[unsafe(no_mangle)]
pub extern "C" fn take_changed(caller: u32, part: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    edit_part(&mut outside, me, part >= PARTS, |edit| {
        // Somebody has found the tables broken. What they say goes to no disk, and the save ends as one that was cut off.
        if !global::broken().is(broken::NONE) {
            ground::trap();
        }
        let sheet = Sheet::new(edit);
        if !has_something() {
            // What an earlier part has said about that stays.
            return Part::Last;
        }
        edit.set(head().is_committing(), true);
        // Whoever looks without the lock and finds less in the lists also sees that a save goes on. On ARM only with the atomic load, as
        // in `lose_name`.
        edit.confirm(head().is_committing());
        head().is_committing().load();
        while let Some(next) = next_changed() {
            let has_room = match next {
                Changed::Name(entry) => take_name(sheet, edit, entry),
                Changed::File(inode) => take_inode(sheet, edit, inode),
            };
            if !has_room {
                return Part::More;
            }
            edit.savepoint();
        }
        freeze_pages(sheet, edit);
        Part::Last
    })
    .into()
}
#[inline(always)]
fn has_something() -> bool {
    next_changed().is_some() || !head().dirty_pages().is(store::END)
}

enum Changed {
    Name(EntryId),
    File(InodeId),
}
/// Files only once there are no names.
#[inline(always)]
fn next_changed() -> Option<Changed> {
    let name = EntryId::from_word(head().dirty_entries().get());
    let file = || InodeId::from_word(head().dirty_inodes().get());
    name.map(Changed::Name)
        .or_else(|| file().map(Changed::File))
}

/// False when the sheet is full.
#[inline(always)]
fn take_name(sheet: Sheet, edit: Edit, entry: EntryId) -> bool {
    let row = entry.row();
    let Some(parent) = row.parent().get() else {
        ground::broken(ground::Place::EntryWithoutParent, entry.number());
    };
    let length = row.length().get();
    let is_gone = length & dentry_flag::GONE as u32 != 0;
    let is_saved = length & dentry_flag::SAVED as u32 != 0;
    let has_room = match (is_gone, is_saved) {
        (false, _) => sheet.put_name(entry, parent),
        (true, true) => sheet.put_name_gone(entry, parent),
        (true, false) => true,
    };
    if !has_room {
        return false;
    }
    edit.set(head().dirty_entries(), row.dirty().get());
    edit.set(row.dirty(), 0);
    if is_gone {
        free_entry(edit, store::FIRST_VOLUME, entry);
    } else {
        edit.set(row.length(), length | dentry_flag::SAVED as u32);
    }
    true
}
/// The same for a file. One that is open without a name stays on the disk until it is closed.
#[inline(always)]
fn take_inode(sheet: Sheet, edit: Edit, inode: InodeId) -> bool {
    let row = inode.row();
    // The disk has no place for the mark that says of old pages that they are none of the file any more.
    renewals::finish(edit, inode);
    let is_gone = row.mode().is(Mode::FREE);
    let file = row.file().get();
    let has_room = match (is_gone, file & store::ON_DISK != 0) {
        (false, _) => sheet.put_inode(inode),
        (true, true) => sheet.put_gone(inode),
        (true, false) => true,
    };
    if !has_room {
        return false;
    }
    edit.set(head().dirty_inodes(), row.dirty().get());
    edit.set(row.cut(), store::NO_CUT as u32);
    let is_empty = row.mode().get().is(FileType::Dir) && row.count().is(0);
    if is_gone || is_empty {
        lose_table(edit, inode);
    }
    if is_gone {
        // This is the word that has said which file is the next one.
        free_inode(edit, inode);
    } else {
        edit.set(row.dirty(), 0);
        edit.set(row.file(), file | store::ON_DISK);
    }
    true
}

/// Whoever changes one of these pages from here on gets a new one in its place, until the save is over. They follow each other in the
/// order in which they were changed first, so what was written in a row gets places in a row.
#[inline(always)]
fn freeze_pages(sheet: Sheet, edit: Edit) {
    let head = head();
    // Those that somebody could take again are among them.
    edit.set(head.page_again(), None);
    let mut frozen = None;
    let mut next = PageId::from_word(head.dirty_pages().get());
    while next.is_some() {
        let mut count = 0;
        while let Some(page) = next
            && count < PAGES_AT_ONCE
        {
            next = PageId::from_word(page.row().next_dirty().get());
            frozen = freeze(edit, page, frozen);
            count += 1;
        }
        edit.set(head.dirty_pages(), next.map_or(store::END, PageId::word));
        edit.add(head.dirty_page_count(), -count);
        // The disk Worker counts them only once they are written. Until then nobody else gets their room.
        edit.add(head.disk_free(), -count);
        edit.savepoint();
    }
    sheet.so_far().frozen().put(frozen);
}
/// Answers the first page that is frozen then, where `last` was.
#[inline(always)]
fn freeze(edit: Edit, page: PageId, last: Option<PageId>) -> Option<PageId> {
    let row = page.row();
    let state = row.state().get();
    if state & page_state::DROPPED != 0 {
        edit.set_hot(row.state(), 0);
        release_page(edit, page);
        return last;
    }
    if state & page_state::HELD != 0 {
        // Somebody fills it for a long write, and it isn't in a file yet.
        edit.set_hot(row.state(), page_state::HELD);
        return last;
    }
    edit.set_hot(row.state(), page_state::FROZEN);
    edit.set_hot(row.next(), last);
    Some(page)
}

/// Whoever stops everybody has the lock, so that nobody is in the middle of a change then.
#[cold]
#[inline(never)]
fn without_inode(outside: &mut Outside, me: Owner, page: PageId) -> Answer {
    lock::with(outside, me, |_| -> Result<Done, Refusal> {
        ground::broken(ground::Place::PageWithoutInode, page.number())
    })
    .into()
}
/// A page that has to be written: the page, its file and its place there.
const FROZEN_PAGE: u32 = 3 * WORD;
/// Puts them onto the stage, from `first` on. Answers how many these are, and `TakenPart` says where to go on. It takes no lock,
/// because nobody changes the rows of these pages but the disk Worker: others only note that they need one no longer.
#[unsafe(no_mangle)]
pub extern "C" fn frozen_pages(caller: u32, first: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    let stage = me.area().disk_stage();
    let most = stage.len() / FROZEN_PAGE;
    let mut next = PageId::from_word(first);
    let mut count = 0;
    while let Some(page) = next
        && count < most
    {
        let row = page.row();
        // The save that this Worker makes keeps the page.
        let Some(inode) = row.inode().get() else {
            return without_inode(&mut outside, me, page);
        };
        let words = stage.part(count * FROZEN_PAGE, FROZEN_PAGE);
        words.put_word(0, page.number());
        words.put_word(WORD, number_of(inode));
        words.put_word(2 * WORD, row.index().get() as u32);
        next = row.next().get();
        count += 1;
    }
    me.area().taken_part().frozen().put(next);
    Answer::from_number(count as i32)
}
