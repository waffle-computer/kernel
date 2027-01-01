//! A saved directory can leave whole or keep a table of its names that are only on disk. In the latter case each name
//! changes places with its table entry in one edit, see `single`.
//!
//! TypeScript reads and checks what comes from the disk, and says which directory can go. The names of a large one come in several
//! parts, and others have the lock in between. Until all of them are there they are only on a list that begins in the head of
//! the tables, and no path leads to them.
use super::cache::{inode_at, is_saved, is_still, pages_leave};
use super::records::Text;
use super::{WORD, begin};
use crate::entries::{
    free_entry, free_pieces, link_to, pieces, put_name, put_pieces, rows_for_name, rows_of,
};
use crate::leaf::child_of;
use crate::names::free_inode;
use crate::pages::pages_of;
use crate::path::Name;
use abi::layout::{
    Absent, Errno, FileType, Leaving, dentry_flag, given_name, mode_flag, saved, store,
};
use abi::{Answer, Refusal};
use ground::Cut;
use ground::bytes::Bytes;
use ground::edit::{Edit, Names, edit};
use ground::free::{Free, Listed, has_free};
use ground::ids::{EntryId, InodeId};
use ground::lock::{self, Quiet};
use ground::tables::area::FreeRows;
use ground::tables::store::{Entry, Inode, Mode, PAGE_WORDS, Place, bucket, head};
use ground::word::Named;

mod single;

const DIRECT: u32 = store::DIRECT_PAGES as u32;
/// So many names are put into the directory in one step.
const AT_ONCE: u32 = 64;
/// Programs of the system image stay only while their directory has no more than one of so many rows. The others need room, too.
const PROGRAMS_SHARE: u32 = 4;

// Names that come

/// A name as TypeScript has put it onto the stage, see `GIVEN_NAME` in `area.ts`.
#[derive(Clone, Copy)]
struct Given {
    /// Its file, when that is in memory by another name. Otherwise the rest of what is known of it follows the name.
    row: Option<InodeId>,
    file: u32,
    cookie: i32,
    name: &'static Bytes,
    /// Where the inode is on the stage, as the tree has it, and then its first pages, as the words of its row say it.
    inode: u32,
    /// How long the text of a link is behind that, or what says where the contents of a file are.
    text: u32,
}
impl Given {
    #[inline(always)]
    fn at(stage: &'static Bytes, at: u32) -> Given {
        let head = |place: u32| stage.word(at + place);
        let bytes = head(given_name::LENGTH);
        let name = at + given_name::WORDS;
        Given {
            row: InodeId::from_word(head(given_name::ROW) as i32),
            file: head(given_name::FILE),
            cookie: head(given_name::COOKIE) as i32,
            name: stage.part(name, bytes),
            inode: name + bytes.next_multiple_of(WORD),
            text: head(given_name::TEXT),
        }
    }
    #[inline(always)]
    fn places(self) -> u32 {
        self.inode + saved::WORDS
    }
    #[inline(always)]
    fn text_at(self) -> u32 {
        self.places() + DIRECT * WORD
    }
    #[inline(always)]
    fn end(self) -> u32 {
        match self.row {
            Some(_) => self.inode,
            None => self.text_at() + self.text,
        }
    }
    /// Whether there is a row for all of it.
    #[inline(always)]
    fn has_room(self, quiet: Quiet) -> bool {
        let of_name = rows_for_name(self.name.len());
        match self.row {
            Some(_) => has_free::<EntryId>(quiet, of_name),
            None => {
                has_free::<InodeId>(quiet, 1)
                    && has_free::<EntryId>(quiet, of_name + pieces(self.text))
            }
        }
    }
}

/// Whether the names of this directory still have to come. Answers 1 when they do, and `ENOSPC` when there is no room for so many
/// files and so many rows of names and texts.
#[unsafe(no_mangle)]
pub extern "C" fn expect_names(
    caller: u32,
    inode: i32,
    file: u32,
    rows: u32,
    entries: u32,
) -> Answer {
    let (me, mut outside) = begin(caller);
    let inode = inode_at(inode);
    if !head().coming_first().is(None) {
        ground::trap();
    }
    lock::with(&mut outside, me, |locked| {
        let quiet = locked.quiet();
        if !is_awaited(inode, file) {
            return Ok(false);
        }
        if has_free::<InodeId>(quiet, rows) && has_free::<EntryId>(quiet, entries) {
            Ok(true)
        } else {
            Err(Refusal::from(Errno::ENOSPC))
        }
    })
    .into()
}
/// It can be gone by now, or somebody else needed its names, too.
#[inline(always)]
fn is_awaited(inode: InodeId, file: u32) -> bool {
    let row = inode.row();
    is_still(inode, file) && row.mode().get().is(FileType::Dir) && row.absent().is(Absent::All)
}

/// The next `count` names of a directory that is expected are on the stage. Where their files are now is there afterwards, a word for
/// each. A file that has two names must not come twice, so TypeScript says from the second one on which row it has. Programs may have
/// taken the room meanwhile. Then all that has come is given back, and the answer is `ENOSPC`.
#[unsafe(no_mangle)]
pub extern "C" fn put_names(caller: u32, directory: i32, count: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let stage = me.area().disk_stage();
    let directory = inode_at(directory);
    edit(&mut outside, me, |edit| {
        let mut at = 0;
        for name in 0..count {
            let given = Given::at(stage, at);
            at = given.end();
            if !given.has_room(edit.quiet()) {
                give_back(edit);
                return Err(Refusal::from(Errno::ENOSPC));
            }
            let child = match given.row {
                Some(child) => named_once_more(edit, child, given.file),
                None => put_file(edit, stage, given, directory),
            };
            put_entry(edit, given, child, None);
            // What is there was read before, and is longer than this.
            stage.put_word(name * WORD, child.number());
            edit.savepoint();
        }
        Ok(())
    })
    .into()
}
/// Another name may have brought it already, and then it can be newer than the tree.
#[inline(always)]
fn named_once_more(edit: Edit, child: InodeId, file: u32) -> InodeId {
    if !is_still(child, file) {
        ground::trap();
    }
    edit.add(child.row().named(), 1);
    child
}
/// The disk can name pages behind the end of a file, also in a map that comes only later. So its next cut has to look for them.
#[inline(always)]
fn mode_of_loaded(from: &Bytes) -> Mode {
    let mode = Mode::saved(from.word(saved::MODE));
    if mode.is(FileType::File) {
        mode.with(mode_flag::RESERVED)
    } else {
        mode
    }
}
/// A row for a file that isn't in memory.
#[inline(always)]
fn put_file(edit: Edit, stage: &'static Bytes, given: Given, directory: InodeId) -> InodeId {
    let Some(free) = Free::<InodeId>::find(edit.quiet()) else {
        ground::broken(ground::Place::FreeRowsMissing, 0);
    };
    let from = stage.part(given.inode, saved::WORDS);
    let row = free.id.row();
    edit.open(free.id);

    // Of a free row, only the words that say it is free, or lead to the next one. And below those that every free row has at 0.
    let mut notes = edit.notes();
    let taking = free.note(&mut notes);
    let mode = notes.note(row.mode());
    let dirty = notes.note(row.dirty());
    let marked = notes.mark();
    taking.take(marked);
    marked.put(mode, mode_of_loaded(from));
    marked.put(dirty, 0);
    let new = free.fresh();
    marked.fill(
        new.field(|row| row.uid().raw()),
        from.word(saved::UID) as i32,
    );
    marked.fill(
        new.field(|row| row.gid().raw()),
        from.word(saved::GID) as i32,
    );
    marked.fill(new.field(Inode::links), from.word(saved::NLINK));
    marked.fill(new.field(Inode::accessed), from.long(saved::ATIME) as i64);
    marked.fill(new.field(Inode::modified), from.long(saved::MTIME) as i64);
    marked.fill(new.field(Inode::changed), from.long(saved::CTIME) as i64);
    marked.fill(new.field(Inode::volume), store::FIRST_VOLUME);
    // An interrupted load must restore the number the free row had before it.
    edit.set(row.file(), given.file as i32 | store::ON_DISK);
    marked.fill(new.field(Inode::cut), store::NO_CUT as u32);
    if row.mode().get().is(FileType::Dir) {
        let count = from.word(saved::COUNT);
        marked.fill(new.field(Inode::size), from.word(saved::SIZE) as f64);
        marked.fill(new.field(Inode::parent), Some(directory));
        marked.fill(new.field(Inode::first), None);
        marked.fill(new.field(Inode::last), None);
        marked.fill(new.field(Inode::count), count);
        marked.fill(new.field(Inode::above), 0);
        marked.fill(new.field(Inode::cookie), from.word(saved::COOKIE) as i32);
        edit.set(
            row.absent(),
            if count > 0 { Absent::All } else { Absent::None },
        );
        return free.id;
    }
    let contents = from.long(saved::CONTENTS);
    // Only when it isn't the same is it on the disk.
    let contents = if contents == 0 {
        from.long(saved::MTIME)
    } else {
        contents
    };
    let size = from.word(saved::SIZE_HIGH) as u64;
    let size = size << u32::BITS | from.word(saved::SIZE) as u64;
    marked.fill(new.field(Inode::size), size as f64);
    marked.fill(new.field(Inode::contents), contents as i64);
    marked.fill(new.field(Inode::named), 1);
    marked.fill(new.field(Inode::aux), from.word(saved::AUX) as i32);
    let text = stage.part(given.text_at(), given.text);
    if row.mode().get().is(FileType::File) {
        put_places(edit, row, stage.part(given.places(), DIRECT * WORD));
        if !text.is_empty() {
            put_pieces(edit, new.field(Inode::source), text);
        }
        return free.id;
    }
    // Every free row has nothing here. Its next file would take the text for a page, so an undo has to put nothing back.
    edit.set(row.text(), None);
    // A directory that is gone has left something in these two.
    marked.fill(new.field(Inode::above), 0);
    marked.fill(new.field(Inode::cookie), 0);
    if !text.is_empty() {
        put_pieces(edit, new.field(Inode::text), text);
    }
    free.id
}
/// Where the pages of a file are that comes from the disk. The places of all others are looked up when somebody needs them.
#[inline(always)]
fn put_places(edit: Edit, row: &'static Inode, places: &Bytes) {
    for at in 0..DIRECT {
        let place = places.word(at * WORD) as i32;
        if place > 0 {
            ground::trap();
        }
        edit.set(row.direct().at(at).raw(), place);
    }
    let pages = pages_of(row.size().get());
    if pages > DIRECT {
        edit.set(row.indirect(), Place::OnDisk);
    }
    if pages > DIRECT + PAGE_WORDS {
        edit.set(row.double(), Place::OnDisk);
    }
}
/// Add to the private list of names coming together, or publish a single name just before the
/// next one to be considered for eviction. A private name uses its bucket link to remember
/// whether its file was there before, see `has_brought_file`.
#[inline(always)]
fn put_entry(edit: Edit, given: Given, child: InodeId, here: Option<(InodeId, Option<EntryId>)>) {
    let Some(free) = Free::<EntryId>::find(edit.quiet()) else {
        ground::broken(ground::Place::FreeRowsMissing, 0);
    };
    let (first, last, before) = match here {
        Some((directory, before)) => (directory.row().first(), directory.row().last(), before),
        None => (head().coming_first(), head().coming_last(), None),
    };
    let behind = before.map_or(last, |entry| entry.row().previous());
    let previous = behind.get();
    let name = Name::new(given.name);

    let mut notes = edit.notes();
    let taking = free.note(&mut notes);
    let next = notes.note(free.id.row().next());
    let link = notes.note(previous.map_or(first, |entry| entry.row().next()));
    let back = notes.note(behind);
    let marked = notes.mark();
    taking.take(marked);
    let new = free.fresh();
    // It gets its directory last.
    marked.fill(new.field(Entry::child), Some(child));
    marked.fill(new.field(Entry::hash), name.hash);
    marked.fill(
        new.field(Entry::length),
        name.text.len() | dentry_flag::SAVED as u32,
    );
    marked.fill(new.field(Entry::cookie), given.cookie);
    marked.put(next, before);
    marked.fill(new.field(Entry::previous), previous);
    marked.fill(new.field(Entry::dirty), 0);
    marked.fill(new.field(Entry::bucket_next), given.row.map(|_| free.id));
    marked.put(link, Some(free.id));
    marked.put(back, Some(free.id));
    put_name(edit, new, name.text);
    if let Some((directory, _)) = here {
        show_name(edit, free.id, directory);
    }
}

/// All names of the directory have come. From here on everybody finds them. Answers 0 when nobody needs them any more.
#[unsafe(no_mangle)]
pub extern "C" fn names_there(caller: u32, inode: i32, file: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let inode = inode_at(inode);
    edit(&mut outside, me, |edit| {
        if !is_awaited(inode, file) {
            give_back(edit);
            return Ok::<_, Refusal>(false);
        }
        let (row, head) = (inode.row(), head());
        edit.set(row.first(), head.coming_first().get());
        edit.set(row.last(), head.coming_last().get());
        edit.set(head.coming_first(), None);
        edit.set(head.coming_last(), None);
        edit.set(head.coming_in(), Some(inode));
        edit.savepoint();
        show_names(edit, inode);
        Ok(true)
    })
    .into()
}
/// Puts the names on the list of a directory where a lookup finds them. Should this Worker end in the middle, the directory still
/// counts as absent, and `lose_disk` goes on.
#[inline(never)]
pub fn show_names(edit: Edit, directory: InodeId) {
    let mut next = directory.row().first().get();
    while next.is_some() {
        edit.open_names(Names::Come, directory, directory);
        let mut count = 0;
        while let Some(entry) = next
            && count < AT_ONCE
        {
            next = entry.row().next().get();
            show_name(edit, entry, directory);
            count += 1;
        }
        edit.savepoint();
    }
    edit.open_names(Names::Come, directory, directory);
    edit.set(directory.row().absent(), Absent::None);
    edit.set(head().coming_in(), None);
    edit.savepoint();
}
#[inline(always)]
fn show_name(edit: Edit, entry: EntryId, directory: InodeId) {
    let row = entry.row();
    if !row.parent().is(None) {
        return;
    }
    let mut notes = edit.notes();
    let above = notes.note(row.parent());
    let next = notes.note(row.bucket_next());
    let bucket = notes.note(bucket(directory, row.hash().get()));
    let marked = notes.mark();
    marked.put(above, Some(directory));
    marked.put(next, bucket.get());
    marked.put(bucket, Some(entry));
}
/// Whether the file of a name that is coming has come with it.
#[inline(always)]
fn has_brought_file(entry: &'static Entry) -> bool {
    entry.bucket_next().is(None)
}
/// Whether this file has come with names that nobody can find yet. No path leads to it, and [`give_back`] can still free it. So whoever
/// knows only its row must not open it.
#[inline(always)]
pub fn is_coming(inode: InodeId) -> bool {
    let mut next = head().coming_first().get();
    while let Some(entry) = next {
        let row = entry.row();
        if has_brought_file(row) && child_of(entry) == inode {
            return true;
        }
        next = row.next().get();
    }
    false
}
/// Nobody gets the names that have come. The last one goes first, so a file that has come goes after all its names.
#[inline(never)]
pub fn give_back(edit: Edit) {
    let (first, last) = (head().coming_first(), head().coming_last());
    while let Some(entry) = last.get() {
        let row = entry.row();
        let (child, previous) = (child_of(entry), row.previous().get());
        edit.set(last, previous);
        edit.set(
            previous.map_or(first, |previous| previous.row().next()),
            None,
        );
        loses_last_name(edit, child);
        // One that was there before stays, also when it has no other name in memory: the tree can lack what programs have changed in it.
        // The disk Worker knows of it, and `let_file_go` takes it once the tree has all of it.
        if has_brought_file(row) {
            free_file(edit, child);
        }
        free_entry(edit, store::FIRST_VOLUME, entry);
        edit.savepoint();
    }
}

// Names that leave

/// Lets all names of a directory leave, if they are saved and nobody uses what they lead to. `keep` is a file that has to stay, or 0.
/// How many rows that made free is in `FreeRows` then.
#[unsafe(no_mangle)]
pub extern "C" fn let_names_go(caller: u32, inode: i32, file: u32, keep: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    let (inode, keep) = (inode_at(inode), InodeId::from_word(keep));
    let made = me.area().free_rows().none();
    edit(&mut outside, me, |edit| {
        let row = inode.row();
        let has_names = is_still(inode, file)
            && row.mode().get().is(FileType::Dir)
            && !row.count().is(0)
            && row.absent().is(Absent::None);
        if !has_names {
            return Ok::<_, Refusal>(Leaving::NotHere);
        }
        if !may_all_go(row, keep) {
            return Ok(Leaving::Stays);
        }
        // Whoever finds a name can still use it, and whoever doesn't asks for it.
        edit.open_names(Names::Move, inode, inode);
        edit.set(row.absent(), Absent::All);
        drain(edit, inode, made);
        Ok(Leaving::Gone)
    })
    .into()
}
/// Everybody now sees a directory whose names need to be fetched again. After a stop,
/// names not yet freed are still usable, like those of any partly evicted directory.
fn drain(edit: Edit, inode: InodeId, made: &'static FreeRows) {
    edit.savepoint();
    while let Some(entry) = inode.row().first().get() {
        let_name_go(edit, inode, entry, made, None);
        edit.savepoint();
    }
}
#[inline(always)]
pub(super) fn may_all_go(directory: &'static Inode, keep: Option<InodeId>) -> bool {
    // It has lost a name that the tree still has. That one would come back with the others.
    if !directory.dirty().is(0) {
        return false;
    }
    let keeps_programs = directory.count().get() <= InodeId::count() / PROGRAMS_SHARE;
    let mut next = directory.first().get();
    while let Some(entry) = next {
        if !may_go(entry, keep, keeps_programs) {
            return false;
        }
        next = entry.row().next().get();
    }
    true
}
#[inline(always)]
fn may_go(entry: EntryId, keep: Option<InodeId>, keeps_programs: bool) -> bool {
    let child = child_of(entry);
    let row = child.row();
    let mode = row.mode().get();
    // Programs of the image have their bytes in memory, so they can start also when the disk is gone for good. They need their
    // names for that, and nobody could bring those back.
    let is_for_starts = keeps_programs && mode.has(mode_flag::OF_IMAGE);
    if !entry.row().dirty().is(0) || keep == Some(child) || is_for_starts || !is_idle(child) {
        return false;
    }
    if mode.is(FileType::Dir) {
        // One with a table has to give its pages back first.
        return match row.absent().get() {
            Some(Absent::None) => row.count().is(0),
            Some(Absent::All) => true,
            Some(Absent::Some) | None => false,
        };
    }
    is_saved(row)
}
/// Nobody uses it, and the tree has all of it but its pages.
#[inline(always)]
fn is_idle(inode: InodeId) -> bool {
    let row = inode.row();
    let (word, bit) = inode.stays();
    row.dirty().is(0) && row.opens().is(0) && word.get() & bit == 0
}
/// Its file leaves memory with it, unless another name of that is still there.
#[inline(always)]
fn let_name_go(
    edit: Edit,
    directory: InodeId,
    entry: EntryId,
    made: &'static FreeRows,
    table: Option<super::away::Table>,
) -> bool {
    let row = entry.row();
    let child = child_of(entry);
    if child.row().named().is(1) {
        pages_leave(edit, child);
    }
    // Releasing file pages has savepoints of its own. Only after the last one may the table
    // gain a name, in the same change that removes the entry from the directory.
    if let Some(table) = table
        && !super::away::add(edit, table, row.hash().get(), row.cookie().get())
    {
        return false;
    }
    edit.open_names(Names::Move, directory, child);
    let previous = row.previous().get();
    let next = row.next().get();
    let mut notes = edit.notes();
    let in_bucket = notes.note(link_to(entry, bucket(directory, row.hash().get())));
    let first = notes.note(previous.map_or(directory.row().first(), |entry| entry.row().next()));
    let behind = notes.note(next.map_or(directory.row().last(), |next| next.row().previous()));
    let marked = notes.mark();
    marked.put(in_bucket, row.bucket_next().get());
    marked.put(first, next);
    marked.put(behind, previous);
    made.add(0, rows_of(entry));
    if loses_last_name(edit, child) {
        made.add(1, free_file(edit, child));
    }
    free_entry(edit, store::FIRST_VOLUME, entry);
    true
}
/// One of its names is not in memory any more. Answers whether that was the last one there.
#[inline(always)]
fn loses_last_name(edit: Edit, child: InodeId) -> bool {
    let row = child.row();
    if row.mode().get().is(FileType::Dir) {
        return true;
    }
    edit.add(row.named(), -1);
    row.named().is(0)
}
/// Frees the row of a file that is on the disk with all that it has, and none of its pages in memory. Its number is not free.
/// Answers how many rows of its text are free, too.
#[inline(never)]
fn free_file(edit: Edit, inode: InodeId) -> u32 {
    let row = inode.row();
    let is_used = if row.mode().get().is(FileType::Dir) {
        !row.away().is(None)
    } else {
        !row.named().is(0)
    };
    if is_used || row.mode().is(Mode::FREE) {
        ground::broken(ground::Place::InodeStillInUse, inode.number());
    }
    let text = Text::of(row);
    edit.open(inode);
    if text.bytes > 0 {
        free_pieces(edit, store::FIRST_VOLUME, text.first);
    }
    // Whoever gets the row expects no page.
    for at in 0..DIRECT {
        edit.set(row.direct().at(at), Place::Hole);
    }
    edit.set(row.indirect(), Place::Hole);
    edit.set(row.double(), Place::Hole);
    edit.set(row.mode(), Mode::FREE);
    // The tree still owns this number. A lookup of the evicted file must not find it in a free row.
    edit.set(row.file(), 0);
    free_inode(edit, inode);
    pieces(text.bytes)
}

/// A file leaves memory of which no name is there. Its names all are in directories that aren't.
#[unsafe(no_mangle)]
pub extern "C" fn let_file_go(caller: u32, inode: i32, file: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let inode = inode_at(inode);
    edit(&mut outside, me, |edit| {
        let row = inode.row();
        let is_loose = is_still(inode, file)
            && !row.mode().get().is(FileType::Dir)
            && !row.links().is(0)
            && row.named().is(0);
        if !is_loose {
            return Ok::<_, Refusal>(Leaving::NotHere);
        }
        // Also while somebody has it open. When one of its names is coming just then, nobody hears of the close.
        if !is_idle(inode) || !is_saved(row) {
            return Ok(Leaving::Stays);
        }
        pages_leave(edit, inode);
        free_file(edit, inode);
        Ok(Leaving::Gone)
    })
    .into()
}

/// How many rows are free for files, and for names and texts. It counts no further than what is wanted. The answer is in `FreeRows`.
#[unsafe(no_mangle)]
pub extern "C" fn count_free_rows(caller: u32, rows: u32, entries: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let made = me.area().free_rows().none();
    lock::with(&mut outside, me, |locked| {
        let quiet = locked.quiet();
        made.add(
            count_free::<InodeId>(quiet, rows),
            count_free::<EntryId>(quiet, entries),
        );
        Ok::<_, Refusal>(())
    })
    .into()
}
#[inline(always)]
fn count_free<Id: Listed>(_: Quiet, most: u32) -> u32 {
    let mut count = Id::count() - Id::high().get();
    let mut next = Id::list().get();
    while let Some(id) = next
        && count < most
    {
        next = id.next().get();
        count += 1;
    }
    count
}

/// The disk has lost a name of this file that no program could see. Answers 1 when the file knows, and 0 when the name has to stay
/// until a save has told the tree of other ones.
#[unsafe(no_mangle)]
pub extern "C" fn lose_saved_name(caller: u32, inode: i32, file: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let inode = inode_at(inode);
    edit(&mut outside, me, |edit| {
        let links = inode.row().links();
        if !is_still(inode, file) || links.get() < 2 {
            return Ok::<_, Refusal>(false);
        }
        edit.open(inode);
        edit.add(links, -1);
        Ok(true)
    })
    .into()
}
