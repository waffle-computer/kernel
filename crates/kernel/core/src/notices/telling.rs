//! What happened to a file, for those who watch it, the directory that its name is in, or a whole tree above it. A name is told as
//! the path from the directory that is watched. It is never put together anywhere but in the record, so this goes up from the
//! name each time.
use super::last_names::{LastName, last_name};
use super::{after, is_heard, watches_on};
use crate::notices::records::{is_full, note};
use abi::layout::{FileType, dentry_flag, notices, store, told, watch_bit};
use ground::Cut;
use ground::bytes::Bytes;
use ground::ids::{EntryId, FileWatchId, HandleId, InodeId};
use ground::lock::Locked;
use ground::tables::store::{Entry, NamePiece, entry_count, head};
use ground::word::Named;

/// Of these, those who watch the file itself are told as well as those who watch its directory.
const TOLD_TO_ITSELF: i32 = told::READ
    | told::WRITTEN
    | told::ATTRIBUTES
    | told::CLOSED_WRITER
    | told::CLOSED_READER
    | told::OPENED
    | told::MOVED;
const LONGEST_PATH: u32 = notices::LONGEST_PATH as u32;
const SLASH: u8 = b'/';

/// What a file is called in the directory that is told of it.
#[derive(Clone, Copy)]
pub enum Called {
    Now(EntryId),
    /// It has no name any more, and this was its last one.
    Last(LastName),
}
impl Called {
    #[inline(always)]
    fn parent(self) -> Option<InodeId> {
        match self {
            Called::Now(entry) => entry.row().parent().get(),
            Called::Last(name) => name.parent(),
        }
    }
    #[inline(always)]
    fn bytes(self) -> u32 {
        match self {
            Called::Now(entry) => entry.row().name_bytes(),
            Called::Last(name) => name.text().map_or(0, Bytes::len),
        }
    }
    /// The pieces that it is in, each with where it begins there, as long as `see` agrees.
    #[inline(always)]
    fn each_piece(self, mut see: impl FnMut(&Bytes, u32) -> bool) -> bool {
        match self {
            Called::Now(entry) => each_piece(entry.row(), see),
            Called::Last(name) => name.text().is_none_or(|text| see(text, 0)),
        }
    }
}
/// By which name somebody got to a file.
#[derive(Clone, Copy)]
pub enum By {
    /// Only those who watch the file itself are told, and not those who watch its directory.
    Alone,
    Unknown,
    Name(EntryId),
    /// It has none any more.
    LastName(LastName),
}

/// Something happened to a file. `change` is one of the bits in `layout::told`, and `pair` joins the two halves of a move.
#[inline(always)]
pub fn tell(me: Locked, change: i32, inode: InodeId, by: By, pair: i32) {
    if is_heard(change) {
        tell_watchers(me, change, inode, by, pair);
    }
}
/// The same for a file that was reached through an open one, which remembers under which name it was found.
#[inline(always)]
pub fn tell_open(me: Locked, change: i32, inode: InodeId, handle: HandleId) {
    if is_heard(change) {
        tell_of_handle(me, change, inode, handle);
    }
}
/// The last thing that is told of a file. Its row may be another one's afterwards.
#[inline(always)]
pub fn tell_gone(me: Locked, inode: InodeId) {
    if is_heard(told::GONE) {
        drop_all_on(me, inode);
    }
}

#[inline(never)]
fn tell_of_handle(me: Locked, change: i32, inode: InodeId, handle: HandleId) {
    if is_directory(inode) {
        return tell_watchers(me, change, inode, By::Unknown, 0);
    }
    let hint = handle.row().opened_by();
    let opened = hint.get();
    let known = opened.name().filter(|&entry| is_name_of(entry, inode));
    let entry = known.or_else(|| {
        let found = any_name(inode);
        me.set(hint, opened.or_by(found));
        found
    });
    let by = entry
        .map(By::Name)
        .or_else(|| last_name(inode).map(By::LastName));
    tell_watchers(me, change, inode, by.unwrap_or(By::Unknown), 0);
}
#[inline(never)]
pub fn tell_watchers(me: Locked, change: i32, inode: InodeId, by: By, pair: i32) {
    let what = if is_directory(inode) && change != told::MOVED {
        change | watch_bit::ISDIR
    } else {
        change
    };
    // As on Linux, a change of its attributes is told to all.
    let has_name = change == told::ATTRIBUTES || !inode.row().links().is(0);
    let change = if has_name {
        change
    } else {
        change | watch_bit::EXCL_UNLINK
    };
    let called = match by {
        By::Alone => None,
        By::Unknown => name_of(me, inode).map(Called::Now),
        By::Name(entry) => Some(Called::Now(entry)),
        By::LastName(name) => Some(Called::Last(name)),
    };
    if let Some(called) = called {
        tell_above(me, change, what, called, pair);
    }
    if change & TOLD_TO_ITSELF != 0 {
        tell_here(me, inode, change, what, pair, None, false);
    }
}
#[inline(never)]
fn drop_all_on(me: Locked, inode: InodeId) {
    let mut next = watches_on(inode);
    while let Some(watch) = next {
        next = after(watch, inode);
        if watch.row().mask().get().hears(told::GONE) {
            note(me, watch, told::GONE, 0, None);
        }
        super::drop_watch(me, watch);
    }
}

/// Tells all who watch this file or directory, or only those who do so together with all below it.
fn tell_here(
    me: Locked,
    inode: InodeId,
    change: i32,
    what: i32,
    pair: i32,
    called: Option<Called>,
    only_trees: bool,
) {
    let mut next = watches_on(inode);
    while let Some(watch) = next {
        next = after(watch, inode);
        let heard = watch.row().mask().get();
        if !heard.hears(change) || only_trees && !heard.is_for_tree() {
            continue;
        }
        // One that hears only once, and loses this because too many hear of it, waits for the next change.
        let is_over = heard.is_once() && !is_full(me);
        note(me, watch, what, pair, called);
        if is_over {
            super::drop_watch(me, watch);
        }
    }
}
/// Tells those who watch the directory in which this name is, and those who watch a whole tree with it.
#[inline(always)]
fn tell_above(me: Locked, change: i32, what: i32, called: Called, pair: i32) {
    let Some(parent) = called.parent() else {
        return;
    };
    let top = if is_heard(watch_bit::RECURSIVE) {
        highest(parent, change)
    } else {
        None
    };
    tell_here(me, parent, change, what, pair, Some(called), false);
    let Some(top) = top else {
        return;
    };
    let mut directory = parent;
    while directory != top {
        let Some(above) = directory.row().parent().get() else {
            return;
        };
        directory = above;
        tell_here(me, directory, change, what, pair, Some(called), true);
    }
}
#[inline(always)]
fn hears_tree(watch: FileWatchId, change: i32) -> bool {
    let heard = watch.row().mask().get();
    heard.is_for_tree() && heard.hears(change)
}
/// The highest directory from this one on that somebody watches together with all below it. One that was removed still knows where it
/// was, but it is in no tree any more, and no path leads to it. Whoever watches it directly goes on hearing of its files, as on Linux.
#[inline(always)]
fn highest(directory: InodeId, change: i32) -> Option<InodeId> {
    let mut top = None;
    let mut next = Some(directory);
    while let Some(here) = next {
        if is_tree_watched(here, change) {
            top = Some(here);
        }
        let is_in_tree = here != InodeId::ROOT && !here.row().links().is(0);
        next = here.row().parent().get().filter(|_| is_in_tree);
    }
    top
}
#[inline(always)]
fn is_tree_watched(directory: InodeId, change: i32) -> bool {
    let mut next = watches_on(directory);
    while let Some(watch) = next {
        if hears_tree(watch, change) {
            return true;
        }
        next = after(watch, directory);
    }
    false
}

// Names

#[inline(always)]
pub fn is_directory(inode: InodeId) -> bool {
    inode.row().mode().get().is(FileType::Dir)
}
#[inline(always)]
fn is_name_of(entry: EntryId, inode: InodeId) -> bool {
    if entry.number() >= entry_count() {
        return false;
    }
    let row = entry.row();
    row.child().is(Some(inode))
        && !row.parent().is(None)
        && row.length().get() & dentry_flag::GONE as u32 == 0
}
/// A name of it, and the only one of a directory. The root has none.
#[inline(always)]
fn name_of(me: Locked, inode: InodeId) -> Option<EntryId> {
    if is_directory(inode) {
        name_of_directory(me, inode)
    } else {
        any_name(inode)
    }
}
#[inline(never)]
fn name_of_directory(me: Locked, directory: InodeId) -> Option<EntryId> {
    if directory == InodeId::ROOT {
        return None;
    }
    let hint = me.worker().area().named().at(directory.number());
    if let Some(entry) = hint.get().filter(|&entry| is_name_of(entry, directory)) {
        return Some(entry);
    }
    let mut next = directory.row().parent().get()?.row().first().get();
    while let Some(entry) = next {
        if entry.row().child().is(Some(directory)) {
            break;
        }
        next = entry.row().next().get();
    }
    hint.put(next);
    next
}
/// Goes through all names. Only for a file that was opened before anybody watched, that got another name since, or that a link
/// led to.
#[inline(never)]
fn any_name(inode: InodeId) -> Option<EntryId> {
    if inode.row().links().is(0) {
        return None;
    }
    let mut number = store::ROOT_INO;
    while number < head().entry_high().get() as i32 {
        let entry = EntryId::from_word(number)?;
        if is_name_of(entry, inode) {
            return Some(entry);
        }
        number += 1;
    }
    None
}

// The path from a directory that is watched

/// How long it is. Nothing when it is too long, or when a name on the way is not in memory. Then there is no room for the record,
/// and the reader is told that something was lost.
#[inline(always)]
pub fn length_of(me: Locked, called: Called, top: InodeId) -> Option<u32> {
    let mut length = 0;
    let mut name = called;
    loop {
        length += name.bytes();
        if length > LONGEST_PATH {
            return None;
        }
        let parent = name.parent()?;
        if parent == top {
            return Some(length);
        }
        name = Called::Now(name_of_directory(me, parent)?);
        length += 1;
    }
}
/// Fills all of `path` with it.
#[inline(always)]
pub fn put_path(me: Locked, called: Called, path: &Bytes) {
    let mut end = path.len();
    let mut name = called;
    loop {
        end -= name.bytes();
        name.each_piece(|piece, from| {
            path.part(end + from, piece.len()).take(piece);
            true
        });
        if end == 0 {
            return;
        }
        end -= 1;
        path.put_byte(end, SLASH);
        let above = name.parent();
        let Some(next) = above.and_then(|parent| name_of_directory(me, parent)) else {
            return;
        };
        name = Called::Now(next);
    }
}
/// Whether `path` says exactly this.
#[inline(always)]
pub fn is_path(me: Locked, called: Called, top: InodeId, path: &Bytes) -> bool {
    let mut end = path.len();
    let mut name = called;
    loop {
        let bytes = name.bytes();
        if bytes > end {
            return false;
        }
        end -= bytes;
        if !name.each_piece(|piece, from| is_same(path.part(end + from, piece.len()), piece)) {
            return false;
        }
        let Some(parent) = name.parent() else {
            return false;
        };
        if parent == top || end == 0 {
            return parent == top && end == 0;
        }
        end -= 1;
        let Some(next) = name_of_directory(me, parent).filter(|_| path.byte(end) == SLASH) else {
            return false;
        };
        name = Called::Now(next);
    }
}
/// The pieces that a name is in, each with where it begins there, as long as `see` agrees.
#[inline(always)]
pub fn each_piece(row: &Entry, mut see: impl FnMut(&Bytes, u32) -> bool) -> bool {
    let bytes = row.name_bytes();
    if bytes <= Entry::NAME_BYTES {
        return see(row.name().part(0, bytes), 0);
    }
    let mut next = row.pieces().get();
    let mut done = 0;
    while done < bytes {
        let Some(piece) = next.map(EntryId::piece) else {
            return false;
        };
        let count = (bytes - done).min(NamePiece::BYTES);
        if !see(piece.bytes().part(0, count), done) {
            return false;
        }
        next = piece.next().get();
        done += count;
    }
    true
}
/// Of two that are as long.
#[inline(always)]
fn is_same(a: &Bytes, b: &Bytes) -> bool {
    const LONG: u32 = u64::BITS / u8::BITS;
    let mut done = 0;
    while done + LONG <= a.len() {
        if a.long(done) != b.long(done) {
            return false;
        }
        done += LONG;
    }
    while done < a.len() {
        if a.byte(done) != b.byte(done) {
            return false;
        }
        done += 1;
    }
    true
}
