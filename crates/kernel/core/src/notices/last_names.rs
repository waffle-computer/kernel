//! Under which name a file was known that has none any more. Somebody may still have it open, and whoever watches the directory
//! where the name was hears what is done with the file, as on Linux. The names are in one block, which is there as long as
//! somebody watches files. A new one takes the place of the oldest.
use super::{is_heard, new_block};
use crate::notices::opened::OF_OPEN_FILES;
use crate::notices::telling::{each_piece, is_directory};
use abi::layout::store;
use ground::bytes::Bytes;
use ground::ids::{BlockId, EntryId, InodeId};
use ground::lock::Locked;
use ground::tables::files::BlockOwner;
use ground::tables::notices::watching;
use ground::word::Named;

/// The block says first which row is written next, and how many were ever written.
mod head {
    pub const NEXT_ROW: u32 = 0;
    pub const USED_ROWS: u32 = 4;
    pub const BYTES: u32 = 16;
}
/// The volume, the number of the file there, the row of the directory and its number, and the name with its length. A row can
/// have another file later, but in its volume a number never does. So nobody has to clear a name when its file ends.
mod name {
    pub const VOLUME: u32 = 0;
    pub const FILE_NUMBER: u32 = 4;
    pub const DIRECTORY: u32 = 8;
    pub const DIRECTORY_NUMBER: u32 = 12;
    pub const TEXT_BYTES: u32 = 16;
    pub const TEXT: u32 = 20;
    pub const LONGEST: u32 = 256;
    pub const BYTES: u32 = TEXT + LONGEST;
}
const MOST: u32 = (BlockId::BYTES - head::BYTES) / name::BYTES;

/// The number of its row. A piece of memory would be two words, and then whoever tells of it needs a stack in memory.
#[derive(Clone, Copy)]
pub struct LastName(u32);
impl LastName {
    #[inline(always)]
    fn row(self) -> Option<&'static Bytes> {
        watching().names().get().map(|block| place(block, self.0))
    }
    /// The directory that it was in, unless that is gone.
    #[inline(always)]
    pub fn parent(self) -> Option<InodeId> {
        let row = self.row()?;
        InodeId::from_word(row.word(name::DIRECTORY) as i32)
            .filter(|&parent| is_of(row, parent, name::DIRECTORY_NUMBER))
    }
    #[inline(always)]
    pub fn text(self) -> Option<&'static Bytes> {
        let row = self.row()?;
        Some(row.part(name::TEXT, row.word(name::TEXT_BYTES)))
    }
}
/// Whether a row means the file that is in this one now. `number` is where its number is.
#[inline(always)]
fn is_of(row: &Bytes, inode: InodeId, number: u32) -> bool {
    row.word(number) == number_of(inode)
        && row.word(name::VOLUME) == inode.row().volume().get() as u32
}
#[inline(always)]
fn number_of(inode: InodeId) -> u32 {
    (inode.row().file().get() & !store::ON_DISK) as u32
}
#[inline(always)]
fn place(block: BlockId, index: u32) -> &'static Bytes {
    block
        .bytes()
        .part(head::BYTES + index * name::BYTES, name::BYTES)
}

/// A file loses this name. When it is the last one, and somebody has the file open and somebody watches files, the name is kept.
#[inline(always)]
pub fn keep_last_name(me: Locked, entry: EntryId, inode: InodeId) {
    let row = inode.row();
    if is_heard(OF_OPEN_FILES) && !row.opens().is(0) && row.links().is(1) && !is_directory(inode) {
        keep(me, entry, inode);
    }
}
/// Nothing here is noted: a name that is kept for a change that is taken back is of a file with a name, and nobody asks for it.
#[inline(never)]
fn keep(me: Locked, entry: EntryId, inode: InodeId) {
    let Some(parent) = entry.row().parent().get() else {
        return;
    };
    let block = watching().names().get();
    // Without room nobody hears of the file.
    let Some(block) = block.or_else(|| first_block(me)) else {
        return;
    };
    let about = block.bytes();
    let index = about.word(head::NEXT_ROW);
    let last = place(block, index);
    last.put_word(name::FILE_NUMBER, 0);
    last.put_word(name::DIRECTORY, parent.word() as u32);
    last.put_word(name::DIRECTORY_NUMBER, number_of(parent));
    last.put_word(name::VOLUME, parent.row().volume().get() as u32);
    let length = entry.row().name_bytes();
    last.put_word(name::TEXT_BYTES, length);
    let text = last.part(name::TEXT, length);
    each_piece(entry.row(), |piece, from| {
        text.part(from, piece.len()).take(piece);
        true
    });
    last.put_word(name::FILE_NUMBER, number_of(inode));
    about.put_word(head::USED_ROWS, about.word(head::USED_ROWS).max(index + 1));
    about.put_word(head::NEXT_ROW, (index + 1) % MOST);
}
#[inline(always)]
fn first_block(me: Locked) -> Option<BlockId> {
    let new = new_block(me, BlockOwner::FILE_WATCHES)?;
    new.bytes().part(0, head::BYTES).clear();
    me.set(watching().names(), Some(new));
    Some(new)
}
/// The name that a file without one had last. The newest, because an earlier change with it may have been taken back.
#[inline(always)]
pub fn last_name(inode: InodeId) -> Option<LastName> {
    let block = watching().names().get()?;
    let about = block.bytes();
    let (next, used) = (about.word(head::NEXT_ROW), about.word(head::USED_ROWS));
    (1..=used)
        .map(|back| (next + used - back) % used)
        .find(|&index| is_of(place(block, index), inode, name::FILE_NUMBER))
        .map(LastName)
}
