//! Names in directories: a new one, and one that goes. A name is in the chain of its hash, where every lookup finds it, and in the
//! list of its directory, in the order in which the names came. Whoever changes either has let the readers of names wait.
use crate::disk::name_table_pages;
use crate::inodes::{dirty, is_kept, lacks_room, no_room};
use crate::leaf::child_of;
use crate::path::{LONGEST_NAME, Name, Who};
use crate::shares::{count_rows, may_have};
use abi::Refusal;
use abi::layout::{Errno, FileType, dentry_flag, may, store};
use ground::bytes::Bytes;
use ground::edit::Edit;
use ground::free::{Free, Fresh, Listed, Unread, has_free};
use ground::ids::{EntryId, InodeId};
use ground::tables::store::{Entry, Inode, NamePiece, bucket, head, page_count};
use ground::word::{OrZero, Word};

/// To add names to a directory and take them away.
const MAY_CHANGE: i32 = may::WRITE | may::SEARCH;
const WORD: u32 = 4;

/// Whether somebody may give this name to a file in `parent`, where none has it. `NotHere` is for whoever has looked for it.
#[inline(always)]
pub fn may_add(who: Who, parent: InodeId, name: Name) -> Result<(), Errno> {
    let directory = parent.row();
    // Somebody may still work in a directory that was removed.
    if directory.links().is(0) {
        return Err(Errno::ENOENT);
    }
    if has_zero(name.text) {
        return Err(Errno::EINVAL);
    }
    may_change(who, directory)
}
/// Whether `who` may change the names in a directory.
#[inline(always)]
pub fn may_change(who: Who, directory: &Inode) -> Result<(), Errno> {
    if who.may(directory, directory.mode().get(), MAY_CHANGE) {
        Ok(())
    } else {
        Err(Errno::EACCES)
    }
}
/// No C program could name such a file.
#[inline(always)]
fn has_zero(name: &Bytes) -> bool {
    (0..name.len()).any(|place| name.byte(place) == 0)
}

/// Such a part of the rows stays free then for the names of a directory that is only on the disk. Without them, nothing in it can be
/// deleted, and only that gives the disk room.
const SPARED: u32 = 16;
/// The rows of the longest name. A change can't take a row that it frees itself. So whatever needs more rows than it frees leaves these
/// to those that don't, and a file can get another name that is as long while all others are in use. Names that come back from the disk
/// leave none: with such a folder there can be too few for that.
const FOR_A_MOVE: u32 = 1 + LONGEST_NAME.div_ceil(NamePiece::BYTES);

/// After a reload even the names still in memory need places in the table.
/// Leave a sixteenth for churn and the names needed to start the system.
const AT_START: u32 =
    store::AWAY_PLACES as u32 * store::AWAY_FULL as u32 / store::AWAY_FULL_OF as u32;
const ORDINARY: u32 = AT_START - store::AWAY_PLACES as u32 / 16;

/// What else happens to the rows of names.
#[derive(Clone, Copy)]
pub enum Beside {
    Nothing,
    /// A rename frees these rows. Only a move to another directory
    /// without a replacement adds to the destination's count.
    Leaving {
        rows: u32,
        grows: bool,
    },
    /// A system begins, and needs the name for that. It may have the last row.
    Beginning,
}
impl Beside {
    #[inline(always)]
    fn leaving(self) -> u32 {
        match self {
            Beside::Leaving { rows, .. } => rows,
            Beside::Nothing | Beside::Beginning => 0,
        }
    }
    /// Renaming within a directory or replacing a name does not increase its count.
    #[inline(always)]
    fn full(self, directory: &Inode, volume: i32) -> bool {
        let per_page = match self {
            Beside::Leaving { grows: false, .. } => return false,
            Beside::Beginning => AT_START,
            _ => ORDINARY,
        };
        let count = directory.count().get();
        is_kept(volume) && count >= name_table_pages(page_count()) * per_page
    }
    /// How many rows have to stay free while the name takes `rows`.
    #[inline(always)]
    fn spared(self, rows: u32) -> u32 {
        match self {
            Beside::Beginning => 0,
            _ if rows <= self.leaving() => 0,
            _ => FOR_A_MOVE.saturating_sub(self.leaving()),
        }
    }
}

/// A name that a directory does not have yet, and the row for it.
#[derive(Clone, Copy)]
pub struct NewEntry {
    parent: InodeId,
    name: Name<'static>,
    entry: Free<EntryId>,
}
impl NewEntry {
    /// Looks whether there is room for it, and for a text of `text` bytes that the same change puts into rows of this table.
    #[inline(always)]
    pub fn plan(
        edit: Edit,
        parent: InodeId,
        name: Name<'static>,
        text: u32,
        beside: Beside,
    ) -> Result<NewEntry, Refusal> {
        let (quiet, volume) = (edit.quiet(), parent.row().volume().get());
        if parent.row().cookie().get() > store::LAST_COOKIE
            || beside.full(parent.row(), volume)
            || is_crowded(bucket(parent, name.hash))
        {
            return Err(Errno::ENOSPC.into());
        }
        let rows = rows_for_name(name.text.len()) + pieces(text);
        if !may_have::<EntryId>(volume, rows, beside.leaving()) {
            return Err(Errno::ENOSPC.into());
        }
        // Only a move comes here while the disk takes nothing more. Its old name keeps a row until the disk has heard of it.
        let spared = if lacks_room(volume) {
            EntryId::count() / SPARED
        } else {
            beside.spared(rows)
        };
        if !has_free::<EntryId>(quiet, rows + spared) {
            return Err(no_room(edit, volume, 0));
        }
        Ok(NewEntry {
            parent,
            name,
            entry: Free::find(quiet).ok_or_else(|| no_room(edit, volume, 0))?,
        })
    }
    #[inline(always)]
    pub fn id(self) -> EntryId {
        self.entry.id
    }
    /// Gives the name to `child`. The readers of the directory wait already.
    #[inline(always)]
    pub fn give(self, edit: Edit, child: InodeId) -> EntryId {
        let NewEntry {
            parent,
            name,
            entry,
        } = self;
        let directory = parent.row();
        let row = entry.id.row();
        let cookie = directory.cookie().get();
        let last = directory.last().get();

        // Of a free row, only the words that say it is free, or lead to the next one.
        let mut notes = edit.notes();
        let taking = entry.note(&mut notes);
        let above = notes.note(row.parent());
        let next = notes.note(row.next());
        let bucket = notes.note(bucket(parent, name.hash));
        let link = notes.note(last.map_or(directory.first(), |last| last.row().next()));
        let last_name = notes.note(directory.last());
        let next_cookie = notes.note(directory.cookie());
        let count = notes.note(directory.count());
        let marked = notes.mark();

        taking.take(marked);
        let new = entry.fresh();
        marked.put(above, Some(parent));
        marked.fill(new.field(Entry::child), Some(child));
        marked.fill(new.field(Entry::hash), name.hash);
        marked.fill(new.field(Entry::length), name.text.len());
        marked.fill(new.field(Entry::cookie), cookie);
        marked.put(next, None);
        marked.fill(new.field(Entry::previous), last);
        marked.fill(new.field(Entry::dirty), 0);
        marked.fill(new.field(Entry::bucket_next), bucket.get());
        marked.put(bucket, Some(entry.id));
        marked.put(link, Some(entry.id));
        marked.put(last_name, Some(entry.id));
        marked.put(next_cookie, cookie + 1);
        marked.put(count, count.get() + 1);

        put_name(edit, new, name.text);
        let volume = directory.volume().get();
        count_rows::<EntryId>(edit, volume, rows_for_name(name.text.len()) as i32);
        count_name(edit, child, 1);
        dirty_entry(edit, entry.id, parent);
        entry.id
    }
}
/// The bytes of the name of a new entry. A long one goes into rows of its own.
#[inline(always)]
pub fn put_name(edit: Edit, new: Fresh<EntryId>, text: &Bytes) {
    if text.len() <= Entry::NAME_BYTES {
        put_words(new.id().row().name(), text);
    } else {
        put_pieces(edit, new.field(Entry::pieces), text);
    }
}
/// A program can choose names for one bucket, and every lookup there would take long under the lock.
#[inline(always)]
fn is_crowded(bucket: &Word<OrZero<EntryId>>) -> bool {
    let mut next = bucket.get();
    let mut count = 0;
    while let Some(entry) = next {
        count += 1;
        if count == store::BUCKET_NAMES {
            return true;
        }
        next = entry.row().bucket_next().get();
    }
    false
}
/// Anything but a directory got a name in memory, or lost one.
#[inline(always)]
fn count_name(edit: Edit, child: InodeId, change: i32) {
    let row = child.row();
    if !row.mode().get().is(FileType::Dir) {
        edit.add(row.named(), change);
    }
}
/// The disk Worker has to save this name.
#[inline(always)]
fn dirty_entry(edit: Edit, entry: EntryId, parent: InodeId) {
    let is_kept = is_kept(parent.row().volume().get());
    let list = head().dirty_entries();
    dirty(edit, is_kept, entry.row().dirty(), list, entry);
}

/// Takes a name out of its directory, whose readers wait already. What the change makes new comes before that: it may not get this
/// row.
#[inline(never)]
pub fn take_away(edit: Edit, entry: EntryId) {
    let row = entry.row();
    // `entry_of` has found it with both.
    let Some(parent) = row.parent().get() else {
        ground::broken(ground::Place::EntryWithoutParent, entry.number());
    };
    let child = child_of(entry);
    let directory = parent.row();
    let (previous, next) = (row.previous().get(), row.next().get());

    let mut notes = edit.notes();
    let in_bucket = notes.note(link_to(entry, bucket(parent, row.hash().get())));
    let before = notes.note(previous.map_or(directory.first(), |entry| entry.row().next()));
    let behind = notes.note(next.map_or(directory.last(), |entry| entry.row().previous()));
    let count = notes.note(directory.count());
    let marked = notes.mark();
    marked.put(in_bucket, row.bucket_next().get());
    marked.put(before, next);
    marked.put(behind, previous);
    marked.put(count, count.get() - 1);

    count_name(edit, child, -1);
    let volume = directory.volume().get();
    if !is_kept(volume) {
        return free_entry(edit, volume, entry);
    }
    // The disk may know this name, so its row stays until the disk Worker has written that it is gone.
    let length = row.length();
    edit.set(length, length.get() | dentry_flag::GONE as u32);
    dirty_entry(edit, entry, parent);
}
/// The word that leads to an entry in the chain of its hash.
#[inline(always)]
pub fn link_to(
    entry: EntryId,
    first: &'static Word<OrZero<EntryId>>,
) -> &'static Word<OrZero<EntryId>> {
    let mut link = first;
    loop {
        match link.get() {
            Some(there) if there == entry => return link,
            Some(there) => link = there.row().bucket_next(),
            None => ground::broken(ground::Place::EntryOutsideItsChain, entry.number()),
        }
    }
}
#[inline(always)]
pub fn free_entry(edit: Edit, volume: i32, entry: EntryId) {
    let row = entry.row();
    if row.name_bytes() > Entry::NAME_BYTES {
        free_pieces(edit, volume, row.pieces().get());
    }
    free_row(edit, entry);
    count_rows::<EntryId>(edit, volume, -1);
}
#[inline(always)]
fn free_row(edit: Edit, entry: EntryId) {
    let row = entry.row();
    let mut notes = edit.notes();
    let above = notes.note(row.parent());
    let next = notes.note(row.next());
    let free = notes.note(head().entry_free());
    let marked = notes.mark();
    marked.put(above, None);
    marked.put(next, free.get());
    marked.put(free, Some(entry));
}

// Texts that take rows of their own

/// How many rows the name of an entry takes, with its own.
#[inline(always)]
pub fn rows_of(entry: EntryId) -> u32 {
    rows_for_name(entry.row().name_bytes())
}
#[inline(always)]
pub fn rows_for_name(bytes: u32) -> u32 {
    if bytes > Entry::NAME_BYTES {
        1 + pieces(bytes)
    } else {
        1
    }
}
/// How many rows so many bytes take.
#[inline(always)]
pub fn pieces(bytes: u32) -> u32 {
    bytes.div_ceil(NamePiece::BYTES)
}
/// Puts a long name, or the text of a link, into rows of its own, and leads there from `link`. `NewEntry::plan` has looked that
/// there are enough.
#[inline(never)]
pub fn put_pieces(edit: Edit, mut link: Unread<OrZero<EntryId>>, text: &Bytes) {
    let mut done = 0;
    while done < text.len() {
        let Some(piece) = Free::<EntryId>::find(edit.quiet()) else {
            ground::broken(ground::Place::FreeRowsMissing, 0);
        };
        let mut notes = edit.notes();
        let taking = piece.note(&mut notes);
        // A part of the text goes over this one, if it is so long.
        let next = notes.note(piece.id.row().next());
        let marked = notes.mark();
        taking.take(marked);
        marked.put(next, None);
        marked.fill(link, Some(piece.id));
        link = piece.fresh().field(|row| row.as_piece().next());
        marked.fill(link, None);
        let bytes = (text.len() - done).min(NamePiece::BYTES);
        put_words(piece.id.piece().bytes(), text.part(done, bytes));
        done += NamePiece::BYTES;
    }
}
/// Nobody needs these rows of something in `volume` any more, from the first one on.
#[inline(never)]
pub fn free_pieces(edit: Edit, volume: i32, first: Option<EntryId>) {
    let mut left = first;
    let mut count = 0;
    while let Some(piece) = left {
        left = piece.piece().next().get();
        free_row(edit, piece);
        count += 1;
    }
    count_rows::<EntryId>(edit, volume, -count);
}
/// Whole words, with zeros after the last byte.
#[inline(always)]
fn put_words(to: &Bytes, from: &Bytes) {
    let mut done = 0;
    while done + WORD <= from.len() {
        to.put_word(done, from.word(done));
        done += WORD;
    }
    if done < from.len() {
        to.put_word(done, from.last_word(done));
    }
}
