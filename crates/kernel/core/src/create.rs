//! A new file under a name: its inode and its entry in the directory. The lock is held, and every change goes to the list.
//! Everything that takes `&mut Change` is inlined, so that the change stays in registers.
use crate::path::{Name, Who, missing};
use abi::Refusal;
use abi::layout::{Errno, FileType, may, store};
use ground::bytes::Bytes;
use ground::change::Change;
use ground::free::{Free, has_free};
use ground::ids::{EntryId, InodeId};
use ground::lock::Quiet;
use ground::tables::store::{Entry, Inode, Mode, NamePiece, bucket, head};
use ground::undo::Marked;
use ground::word::{Named, OrZero, Word};

/// To add names to a directory and take them away.
const MAY_CHANGE: i32 = may::WRITE | may::SEARCH;
const WORD: u32 = 4;

/// The time that programs are told, and the one that no other change has. The same, unless the clock was put back.
#[derive(Clone, Copy)]
struct Times {
    now: i64,
    latest: i64,
}
/// Take the time for a change. Each one is later than all before it in this volume, if only by a nanosecond. It is not undone:
/// nobody minds a time that was not used.
#[inline(always)]
fn take_time(change: &Change, ms: f64) -> Times {
    const NS_PER_MS: i64 = 1_000_000;
    let clock = ms as i64 * NS_PER_MS;
    let last = head().latest().get();
    let latest = if clock > last { clock } else { last + 1 };
    // Many changes in one millisecond keep their order in what programs see. A clock that was put back shows.
    let is_put_back = (last >> 32) - (clock >> 32) > 1;
    change.fill(head().latest(), latest);
    Times {
        now: if is_put_back { clock } else { latest },
        latest,
    }
}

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
    /// Looks whether there can be one with this name in `parent`, where none has it. `NotHere` when there is no room for it:
    /// TypeScript may make some, or says why.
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
            return Err(Refusal::NotHere);
        }
        if !who.may(directory, mode, MAY_CHANGE) {
            return Err(Errno::EACCES.into());
        }
        let has_room = !head().is_full().load()
            && directory.cookie().get() <= store::LAST_COOKIE
            && has_free::<EntryId>(quiet, 1 + pieces(name.text.len()))
            && !is_crowded(bucket(parent, name.hash));
        if !has_room {
            return Err(Refusal::NotHere);
        }
        Ok(NewFile {
            name,
            parent,
            inode: Free::find(quiet).ok_or(Refusal::NotHere)?,
            entry: Free::find(quiet).ok_or(Refusal::NotHere)?,
            number: Number::next(directory.volume().get()).ok_or(Refusal::NotHere)?,
        })
    }
    #[inline(always)]
    pub fn make(self, change: &mut Change, maker: Maker) -> InodeId {
        let NewFile {
            name,
            parent,
            inode,
            entry,
            number,
        } = self;
        let times = take_time(change, maker.ms);
        let directory = parent.row();
        let bucket = bucket(parent, name.hash);
        let volume = directory.volume().get();
        let is_kept = volume == store::FIRST_VOLUME && head().is_durable().get();
        let cookie = directory.cookie().get();
        let last = directory.last().get();
        let link = last.map_or(directory.first(), |last| last.row().next());
        let (row, name_row) = (inode.id.row(), entry.id.row());
        // Of a free row, only the words that say it is free, or lead to the next one.
        change.note(number.from);
        inode.note(change);
        change.note(row.mode());
        change.note(row.dirty());
        entry.note(change);
        change.note(name_row.parent());
        change.note(name_row.next());
        change.note(bucket);
        change.note(link);
        change.note(directory.last());
        change.note(directory.cookie());
        change.note(directory.count());
        change.note(directory.modified());
        change.note(directory.changed());
        let marked = change.open(inode.id, parent);

        marked.put(number.from, number.next);
        inode.take(marked);
        fill(marked, row, maker, times, volume, number.file);
        dirty(
            change,
            is_kept,
            row.dirty(),
            head().dirty_inodes(),
            inode.id,
        );

        entry.take(change.mark());
        put_name(change, name_row, name.text);
        let marked = change.mark();
        marked.put(name_row.parent(), Some(parent));
        marked.fill(name_row.child(), Some(inode.id));
        marked.fill(name_row.hash(), name.hash);
        marked.fill(name_row.length(), name.text.len());
        marked.fill(name_row.cookie(), cookie);
        marked.put(name_row.next(), None);
        marked.fill(name_row.previous(), last);
        marked.fill(name_row.dirty(), 0);
        marked.fill(name_row.bucket_next(), bucket.get());
        marked.put(bucket, Some(entry.id));
        marked.put(link, Some(entry.id));
        dirty(
            change,
            is_kept,
            name_row.dirty(),
            head().dirty_entries(),
            entry.id,
        );

        let marked = change.mark();
        marked.put(directory.last(), Some(entry.id));
        marked.put(directory.cookie(), cookie + 1);
        marked.put(directory.count(), directory.count().get() + 1);
        marked.put(directory.modified(), times.now);
        marked.put(directory.changed(), times.latest);
        dirty(
            change,
            is_kept,
            directory.dirty(),
            head().dirty_inodes(),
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
#[inline(always)]
fn fill(marked: Marked, row: &Inode, maker: Maker, times: Times, volume: i32, file: i32) {
    marked.put(row.mode(), Mode::new(FileType::File, maker.permissions));
    marked.fill(row.uid(), maker.who.uid);
    marked.fill(row.gid(), maker.who.gid);
    marked.fill(row.links(), 1);
    marked.fill(row.size(), 0.0);
    marked.fill(row.accessed(), times.now);
    marked.fill(row.modified(), times.now);
    marked.fill(row.changed(), times.latest);
    marked.fill(row.contents(), times.latest);
    marked.fill(row.volume(), volume);
    marked.fill(row.aux(), 0);
    marked.fill(row.is_named(), true);
    marked.put(row.dirty(), 0);
    marked.fill(row.file(), file);
    marked.fill(row.above(), 0);
    marked.fill(row.cookie(), 0);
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
fn put_name(change: &mut Change, row: &Entry, name: &Bytes) {
    if name.len() <= Entry::NAME_BYTES {
        put_words(row.name(), name);
        return;
    }
    let mut link = row.pieces();
    let mut done = 0;
    while done < name.len() {
        // `NewFile::plan` has looked that there are enough.
        let Some(piece) = Free::<EntryId>::find(change.quiet()) else {
            ground::trap();
        };
        piece.note(change);
        // A part of the name goes over this one.
        change.note(piece.id.row().next());
        let marked = change.mark();
        piece.take(marked);
        marked.fill(link, Some(piece.id));
        link = piece.id.piece().next();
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

/// Tells the disk Worker to save a row. Only what is in its volume.
#[inline(always)]
fn dirty<Id: Named>(
    change: &mut Change,
    is_kept: bool,
    link: &Word<i32>,
    list: &Word<i32>,
    id: Id,
) {
    if !is_kept {
        return;
    }
    change.is_for_disk();
    if link.is(0) {
        change.note(link);
        change.note(list);
        let marked = change.mark();
        marked.put(link, list.get());
        marked.put(list, id.word());
    }
}
