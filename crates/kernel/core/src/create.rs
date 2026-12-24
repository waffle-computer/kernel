//! A new file under a name: its inode and its entry in the directory. The lock is held, and every change goes to the list.
//! Everything that takes `&mut Change` is inlined, so that the change stays in registers.
use crate::path::{Name, Who, missing};
use abi::Refusal;
use abi::layout::{Errno, FileType, may, store};
use ground::bytes::Bytes;
use ground::change::Change;
use ground::free::{Free, Fresh, has_free};
use ground::ids::{EntryId, InodeId};
use ground::lock::Quiet;
use ground::tables::store::{Entry, Inode, Mode, NamePiece, bucket, head};
use ground::undo::{Marked, Noted};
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
        let next_file = change.note(number.from);
        let taking_inode = inode.note(change);
        let says = Says {
            mode: change.note(row.mode()),
            dirty: change.note(row.dirty()),
        };
        let taking_entry = entry.note(change);
        let above = change.note(name_row.parent());
        let next = change.note(name_row.next());
        let bucket = change.note(bucket);
        let link = change.note(link);
        let last_name = change.note(directory.last());
        let next_cookie = change.note(directory.cookie());
        let count = change.note(directory.count());
        let modified = change.note(directory.modified());
        let changed = change.note(directory.changed());
        let marked = change.open(inode.id, parent);

        marked.put(next_file, number.next);
        taking_inode.take(marked);
        fill(
            marked,
            inode.fresh(),
            says,
            maker,
            times,
            volume,
            number.file,
        );
        dirty(
            change,
            is_kept,
            row.dirty(),
            head().dirty_inodes(),
            inode.id,
        );

        taking_entry.take(change.mark());
        let new = entry.fresh();
        put_name(change, new, name.text);
        let marked = change.mark();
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
        dirty(
            change,
            is_kept,
            name_row.dirty(),
            head().dirty_entries(),
            entry.id,
        );

        let marked = change.mark();
        marked.put(last_name, Some(entry.id));
        marked.put(next_cookie, cookie + 1);
        marked.put(count, count.get() + 1);
        marked.put(modified, times.now);
        marked.put(changed, times.latest);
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
fn put_name(change: &mut Change, new: Fresh<EntryId>, name: &Bytes) {
    if name.len() <= Entry::NAME_BYTES {
        put_words(new.id().row().name(), name);
        return;
    }
    let mut link = new.field(Entry::pieces);
    let mut done = 0;
    while done < name.len() {
        // `NewFile::plan` has looked that there are enough.
        let Some(piece) = Free::<EntryId>::find(change.quiet()) else {
            ground::trap();
        };
        let taking = piece.note(change);
        // A part of the name goes over this one.
        change.note(piece.id.row().next());
        let marked = change.mark();
        taking.take(marked);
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
        let link = change.note(link);
        let list = change.note(list);
        let marked = change.mark();
        marked.put(link, list.get());
        marked.put(list, id.word());
    }
}
