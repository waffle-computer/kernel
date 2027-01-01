//! What a save writes down about names and files, in the words of the log: see `Record` in `records.ts`. Each record is a final
//! state, and not a step. Files are named by their numbers, and names by the number of their directory and a cookie.
use super::WORD;
use crate::leaf::child_of;
use abi::layout::{FileType, disk_list, log_record, mode_flag, saved, saved_name, store};
use ground::bytes::Bytes;
use ground::edit::Edit;
use ground::ids::{EntryId, InodeId, VolumeId};
use ground::tables::area::TakenPart;
use ground::tables::store::{Entry, Inode, Mode, NamePiece};
use ground::word::Named;

/// In bytes, as everything here: what is in front of the words that a record is about.
const INODE_HEAD: u32 = 4 * WORD;
const ENTRY_HEAD: u32 = 4 * WORD;
const TEXT_HEAD: u32 = 3 * WORD;
const DROP: u32 = 2 * WORD;
const UNENTRY: u32 = 3 * WORD;
/// The type of a file is above its permissions, and that of a name above its length.
const TYPE_SHIFT: u32 = 16;
/// A row for the lists of the disk Worker: which lists, the file and its row.
const LISTED: u32 = 3 * WORD;

/// The stage while a part of a save is written on it: records from its start on, and rows for the lists from its end down.
#[derive(Clone, Copy)]
pub struct Sheet<'held>(Edit<'held>);
impl<'held> Sheet<'held> {
    /// With nothing on it.
    #[inline(always)]
    pub fn new(edit: Edit<'held>) -> Sheet<'held> {
        let sheet = Sheet(edit);
        sheet.so_far().records().put(0);
        sheet.so_far().listed().put(0);
        sheet.so_far().frozen().put(None);
        sheet
    }
    #[inline(always)]
    pub fn so_far(self) -> &'static TakenPart {
        self.0.worker().area().taken_part()
    }
    #[inline(always)]
    fn stage(self) -> &'static Bytes {
        self.0.worker().area().disk_stage()
    }
    /// Whether `bytes` more of records have room, and a row for the lists.
    #[inline(always)]
    fn has_room(self, bytes: u32) -> bool {
        let so_far = self.so_far();
        let used = so_far.records().get() * WORD + so_far.listed().get() * LISTED;
        used + bytes + LISTED <= self.stage().len()
    }
    /// Where the next record goes, which has so many bytes.
    #[inline(always)]
    fn next(self, bytes: u32) -> &'static Bytes {
        let records = self.so_far().records();
        let at = records.get();
        records.put(at + bytes / WORD);
        self.stage().part(at * WORD, bytes)
    }
    #[inline(always)]
    fn list(self, inode: InodeId, lists: u32) {
        let listed = self.so_far().listed();
        let count = listed.get() + 1;
        listed.put(count);
        let words = self
            .stage()
            .part(self.stage().len() - count * LISTED, LISTED);
        put_words(words, [lists, number_of(inode), inode.number()]);
    }

    /// A name that somebody can find. False when there is no room for it.
    #[inline(always)]
    pub fn put_name(self, entry: EntryId, parent: InodeId) -> bool {
        let row = entry.row();
        let length = row.name_bytes();
        let bytes = saved_name::NAME + length.next_multiple_of(WORD);
        if !self.has_room(ENTRY_HEAD + bytes) {
            return false;
        }
        let child = on_disk(child_of(entry));
        let kind = child.row().mode().get().bits() >> TYPE_SHIFT;
        let record = self.next(ENTRY_HEAD + bytes);
        put_words(
            record,
            [
                log_record::ENTRY,
                number_of(parent),
                row.cookie().get() as u32,
                bytes / WORD,
            ],
        );
        let name = record.part(ENTRY_HEAD, bytes);
        name.put_word(saved_name::CHILD, number_of(child));
        name.put_word(saved_name::LENGTH, kind << TYPE_SHIFT | length);
        let text = name.part(saved_name::NAME, bytes - saved_name::NAME);
        if length > Entry::NAME_BYTES {
            copy_pieces(text, row.pieces().get());
        } else {
            copy(text, row.name());
        }
        true
    }
    /// The disk had this name, and it is gone. Its row still says the directory. False when there is no room for it.
    #[inline(always)]
    pub fn put_name_gone(self, entry: EntryId, parent: InodeId) -> bool {
        if !self.has_room(UNENTRY) {
            return false;
        }
        let cookie = entry.row().cookie().get() as u32;
        let words = [log_record::UNENTRY, number_of(parent), cookie];
        put_words(self.next(UNENTRY), words);
        true
    }
    /// A file with all that is known of it but its pages. False when there is no room for it.
    #[inline(always)]
    pub fn put_inode(self, inode: InodeId) -> bool {
        let row = inode.row();
        let text = Text::of(row);
        if !self.has_room(INODE_HEAD + saved::WORDS + TEXT_HEAD + text.bytes) {
            return false;
        }
        let room = self.stage().part(
            self.so_far().records().get() * WORD,
            INODE_HEAD + saved::WORDS,
        );
        let bytes = put_saved(room.part(INODE_HEAD, saved::WORDS), row);
        put_words(
            self.next(INODE_HEAD + bytes),
            [
                log_record::INODE,
                number_of(inode),
                row.cut().get(),
                bytes / WORD,
            ],
        );
        if text.bytes > 0 {
            let record = self.next(TEXT_HEAD + text.bytes);
            let head = [log_record::TEXT, number_of(inode), text.bytes / WORD];
            put_words(record, head);
            copy_pieces(record.part(TEXT_HEAD, text.bytes), text.first);
        }
        let lists = lists_for(row);
        if lists != disk_list::NONE {
            self.list(inode, lists);
        }
        true
    }
    /// The disk had this file, and it is gone with everything that it had. False when there is no room for it.
    #[inline(always)]
    pub fn put_gone(self, inode: InodeId) -> bool {
        if !self.has_room(DROP) {
            return false;
        }
        put_words(self.next(DROP), [log_record::DROP, number_of(inode)]);
        self.list(inode, disk_list::NONE);
        true
    }
}

/// The number of a file, which programs see too.
#[inline(always)]
pub fn number_of(inode: InodeId) -> u32 {
    (inode.row().file().get() & !store::ON_DISK) as u32
}
/// The disk knows nothing of what is mounted, so there the name leads to the directory that the volume hides.
#[inline(always)]
fn on_disk(child: InodeId) -> InodeId {
    let volume = child.row().volume().get();
    if volume == store::FIRST_VOLUME {
        return child;
    }
    let covered = VolumeId::at(volume as u32).row().covered().get();
    covered.unwrap_or_else(|| ground::broken(ground::Place::MountWithoutDirectory, volume as u32))
}
/// Which lists of the disk Worker this one belongs on now, in the bits of `disk_list`. One that nobody can find any more is on none.
#[inline(always)]
fn lists_for(row: &Inode) -> u32 {
    let links = row.links().get();
    if links == 0 {
        return disk_list::NONE;
    }
    if row.mode().get().is(FileType::Dir) {
        let has_names = !row.first().is(None) || !row.away().is(None);
        return if has_names {
            disk_list::WHOLE
        } else {
            disk_list::NONE
        };
    }
    let shared = if links > 1 {
        disk_list::SHARED
    } else {
        disk_list::NONE
    };
    let loose = if row.named().is(0) {
        disk_list::LOOSE
    } else {
        disk_list::NONE
    };
    shared | loose
}

/// What a link says, or what the contents of a file are that are not in the volume.
#[derive(Clone, Copy)]
pub struct Text {
    pub first: Option<EntryId>,
    /// Whole words, or nothing for no text.
    pub bytes: u32,
}
impl Text {
    #[inline(always)]
    pub fn of(row: &Inode) -> Text {
        let mode = row.mode().get();
        if mode.is(FileType::Link) {
            // No link is longer than a path, and the sheet refuses more.
            let bytes = (row.size().get() as u32).next_multiple_of(WORD);
            let first = row.text().get();
            return Text { first, bytes };
        }
        let first = if mode.is(FileType::File) {
            EntryId::from_word(row.aux().get())
        } else {
            None
        };
        let bytes = if first.is_some() {
            store::SOURCE_WORDS as u32 * WORD
        } else {
            0
        };
        Text { first, bytes }
    }
}
/// Writes an inode as the disk has it, see `Saved`, and answers how many bytes that takes. Zeros at the end are left out.
#[inline(always)]
fn put_saved(to: &Bytes, row: &Inode) -> u32 {
    let mode = row.mode().get();
    let size = row.size().get() as u64;
    // On a directory the same bits say something about its names.
    let saved_mode = if mode.is(FileType::File) {
        mode.without(mode_flag::MEMORY_OBJECT | mode_flag::RESERVED)
    } else {
        mode
    };
    to.put_word(saved::MODE, saved_mode.bits());
    to.put_word(saved::NLINK, row.links().get());
    to.put_word(saved::SIZE, size as u32);
    to.put_long(saved::ATIME, row.accessed().get() as u64);
    to.put_long(saved::MTIME, row.modified().get() as u64);
    to.put_long(saved::CTIME, row.changed().get() as u64);
    to.put_word(saved::UID, row.uid().raw().get() as u32);
    to.put_word(saved::GID, row.gid().raw().get() as u32);
    if mode.is(FileType::Dir) {
        put_directory(to, row);
    } else {
        put_file(to, row, mode, (size >> u32::BITS) as u32);
    }
    let mut bytes = saved::WORDS;
    while bytes > 0 && to.word(bytes - WORD) == 0 {
        bytes -= WORD;
    }
    bytes
}
#[inline(always)]
fn put_directory(to: &Bytes, row: &Inode) {
    // One that was removed is in none any more.
    let parent = if row.links().is(0) {
        0
    } else {
        row.parent().get().map_or(0, number_of)
    };
    to.put_word(saved::PARENT, parent);
    to.put_word(saved::COOKIE, row.cookie().get() as u32);
    to.put_word(saved::COUNT, row.count().get());
    to.put_word(saved::AUX, 0);
}
#[inline(always)]
fn put_file(to: &Bytes, row: &Inode, mode: Mode, size_high: u32) {
    let contents = row.contents().get();
    let is_same = contents == row.modified().get();
    let aux = row.aux().get();
    let has_source = aux != 0 && mode.is(FileType::File);
    to.put_long(saved::CONTENTS, if is_same { 0 } else { contents as u64 });
    to.put_word(saved::SIZE_HIGH, size_high);
    let aux = if has_source { store::HAS_SOURCE } else { aux };
    to.put_word(saved::AUX, aux as u32);
}

/// The first words of a record.
#[inline(always)]
fn put_words<const COUNT: usize>(to: &Bytes, words: [u32; COUNT]) {
    let mut at = 0;
    for word in words {
        to.put_word(at, word);
        at += WORD;
    }
}
/// Fills `to`, which is whole words.
#[inline(always)]
fn copy(to: &Bytes, from: &Bytes) {
    let mut at = 0;
    while at < to.len() {
        to.put_word(at, from.word(at));
        at += WORD;
    }
}
/// The same from the rows of a long text.
#[inline(always)]
fn copy_pieces(to: &Bytes, first: Option<EntryId>) {
    let mut next = first;
    let mut done = 0;
    while done < to.len() {
        let Some(piece) = next else {
            ground::broken(
                ground::Place::TextWithoutPiece,
                first.map_or(0, EntryId::number),
            );
        };
        let bytes = (to.len() - done).min(NamePiece::BYTES);
        copy(to.part(done, bytes), piece.piece().bytes());
        next = piece.piece().next().get();
        done += bytes;
    }
}
