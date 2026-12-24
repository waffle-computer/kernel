//! A new file under a name: its inode and its entry in the directory.
use crate::inodes::{Times, dirty, is_kept, lacks_room, no_room};
use crate::path::{Name, Who, missing};
use abi::Refusal;
use abi::layout::{Errno, FileType, may, store};
use ground::bytes::Bytes;
use ground::edit::{Edit, Names};
use ground::free::{Free, Fresh, has_free};
use ground::ids::{EntryId, InodeId};
use ground::lock::Quiet;
use ground::tables::store::{Entry, Inode, Mode, NamePiece, bucket, head};
use ground::undo::{Marked, Noted};
use ground::word::{OrZero, Word};

/// To add names to a directory and take them away.
const MAY_CHANGE: i32 = may::WRITE | may::SEARCH;
const WORD: u32 = 4;

/// The number that programs see. No file of the volume ever had it. All volumes in memory count together, and begin anew.
#[derive(Clone, Copy)]
struct Number {
    from: &'static Word<i32>,
    next: i32,
    file: i32,
}
impl Number {
    /// Nothing when the disk has had as many files as there are numbers.
    #[inline(always)]
    fn next(volume: i32) -> Option<Number> {
        if volume == store::FIRST_VOLUME {
            let from = head().next_file();
            let file = from.get();
            return (1..=store::LAST_FILE).contains(&file).then(|| Number {
                from,
                next: file + 1,
                file,
            });
        }
        let from = head().next_memory_file();
        let file = (from.get() % store::LAST_FILE as u32) as i32 + 1;
        Some(Number {
            from: from.raw(),
            next: file,
            file,
        })
    }
}

/// What a new file gets from whoever makes it. `ms` is what the clock said just before.
#[derive(Clone, Copy)]
pub struct Maker {
    pub who: Who,
    pub permissions: u32,
    pub ms: f64,
}
/// A file that is not there yet, and what making it takes.
#[derive(Clone, Copy)]
pub struct NewFile {
    name: Name<'static>,
    parent: InodeId,
    inode: Free<InodeId>,
    entry: Free<EntryId>,
    number: Number,
}
impl NewFile {
    /// Looks whether there can be one with this name in `parent`, where none has it.
    #[inline(always)]
    pub fn plan(
        quiet: Quiet,
        who: Who,
        parent: InodeId,
        name: Name<'static>,
    ) -> Result<NewFile, Refusal> {
        let directory = parent.row();
        let mode = directory.mode().get();
        match missing(directory, mode) {
            Refusal::Errno(Errno::ENOENT) => {}
            elsewhere => return Err(elsewhere),
        }
        // Somebody may still work in a directory that was removed.
        if directory.links().is(0) {
            return Err(Errno::ENOENT.into());
        }
        if has_zero(name.text) {
            return Err(Errno::EINVAL.into());
        }
        if !who.may(directory, mode, MAY_CHANGE) {
            return Err(Errno::EACCES.into());
        }
        let volume = directory.volume().get();
        if lacks_room(volume) {
            return Err(no_room());
        }
        if directory.cookie().get() > store::LAST_COOKIE || is_crowded(bucket(parent, name.hash)) {
            return Err(Errno::ENOSPC.into());
        }
        if !has_free::<EntryId>(quiet, 1 + pieces(name.text.len())) {
            return Err(no_room());
        }
        Ok(NewFile {
            name,
            parent,
            inode: Free::find(quiet).ok_or(no_room())?,
            entry: Free::find(quiet).ok_or(no_room())?,
            number: Number::next(volume).ok_or(Errno::ENOSPC)?,
        })
    }
    #[inline(always)]
    pub fn make(self, edit: Edit, maker: Maker) -> InodeId {
        let NewFile {
            name,
            parent,
            inode,
            entry,
            number,
        } = self;
        let times = Times::take(edit.quiet(), maker.ms);
        let directory = parent.row();
        let volume = directory.volume().get();
        let is_kept = is_kept(volume);
        let cookie = directory.cookie().get();
        let last = directory.last().get();
        let link = last.map_or(directory.first(), |last| last.row().next());
        let (row, name_row) = (inode.id.row(), entry.id.row());
        edit.open_names(Names::Come, inode.id, parent);

        // Of a free row, only the words that say it is free, or lead to the next one.
        let mut notes = edit.notes();
        let next_file = notes.note(number.from);
        let taking_inode = inode.note(&mut notes);
        let says = Says {
            mode: notes.note(row.mode()),
            dirty: notes.note(row.dirty()),
        };
        let taking_entry = entry.note(&mut notes);
        let above = notes.note(name_row.parent());
        let next = notes.note(name_row.next());
        let bucket = notes.note(bucket(parent, name.hash));
        let link = notes.note(link);
        let last_name = notes.note(directory.last());
        let next_cookie = notes.note(directory.cookie());
        let count = notes.note(directory.count());
        let modified = notes.note(directory.modified());
        let changed = notes.note(directory.changed());
        let marked = notes.mark();

        marked.put(next_file, number.next);
        taking_inode.take(marked);
        let new = inode.fresh();
        fill(marked, new, says, maker, times, volume, number.file);
        taking_entry.take(marked);
        let new = entry.fresh();
        marked.put(above, Some(parent));
        marked.fill(new.field(Entry::child), Some(inode.id));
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
        marked.put(modified, times.now);
        marked.put(changed, times.latest);

        put_name(edit, new, name.text);
        let head = head();
        dirty(edit, is_kept, row.dirty(), head.dirty_inodes(), inode.id);
        dirty(
            edit,
            is_kept,
            name_row.dirty(),
            head.dirty_entries(),
            entry.id,
        );
        dirty(
            edit,
            is_kept,
            directory.dirty(),
            head.dirty_inodes(),
            parent,
        );
        inode.id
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
/// No C program could name such a file.
#[inline(always)]
fn has_zero(name: &Bytes) -> bool {
    (0..name.len()).any(|place| name.byte(place) == 0)
}
/// The words of a free inode that others look at.
#[derive(Clone, Copy)]
struct Says {
    mode: Noted<'static, Mode>,
    dirty: Noted<'static, i32>,
}
#[inline(always)]
fn fill(
    marked: Marked,
    new: Fresh<InodeId>,
    says: Says,
    maker: Maker,
    times: Times,
    volume: i32,
    file: i32,
) {
    marked.put(says.mode, Mode::new(FileType::File, maker.permissions));
    marked.fill(new.field(Inode::uid), maker.who.uid);
    marked.fill(new.field(Inode::gid), maker.who.gid);
    marked.fill(new.field(Inode::links), 1);
    marked.fill(new.field(Inode::size), 0.0);
    marked.fill(new.field(Inode::accessed), times.now);
    marked.fill(new.field(Inode::modified), times.now);
    marked.fill(new.field(Inode::changed), times.latest);
    marked.fill(new.field(Inode::contents), times.latest);
    marked.fill(new.field(Inode::volume), volume);
    marked.fill(new.field(Inode::aux), 0);
    marked.fill(new.field(Inode::is_named), true);
    marked.put(says.dirty, 0);
    marked.fill(new.field(Inode::file), file);
    marked.fill(new.field(Inode::above), 0);
    marked.fill(new.field(Inode::cookie), 0);
}
/// How many rows of their own the bytes of a name take.
#[inline(always)]
fn pieces(bytes: u32) -> u32 {
    if bytes <= Entry::NAME_BYTES {
        0
    } else {
        bytes.div_ceil(NamePiece::BYTES)
    }
}
#[inline(always)]
fn put_name(edit: Edit, new: Fresh<EntryId>, name: &Bytes) {
    if name.len() <= Entry::NAME_BYTES {
        put_words(new.id().row().name(), name);
        return;
    }
    let mut link = new.field(Entry::pieces);
    let mut done = 0;
    while done < name.len() {
        // `NewFile::plan` has looked that there are enough.
        let Some(piece) = Free::<EntryId>::find(edit.quiet()) else {
            ground::trap();
        };
        let mut notes = edit.notes();
        let taking = piece.note(&mut notes);
        // A part of the name goes over this one, if it is so long.
        let next = notes.note(piece.id.row().next());
        let marked = notes.mark();
        taking.take(marked);
        marked.put(next, None);
        marked.fill(link, Some(piece.id));
        link = piece.fresh().field(|row| row.as_piece().next());
        marked.fill(link, None);
        let bytes = (name.len() - done).min(NamePiece::BYTES);
        put_words(piece.id.piece().bytes(), name.part(done, bytes));
        done += NamePiece::BYTES;
    }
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
