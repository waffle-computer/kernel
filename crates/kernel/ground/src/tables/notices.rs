//! Who hears of changes to files: descriptors of `inotify`, and the page. What one has not read yet is in blocks, which it has
//! only as long as there is something in them. The rows of the watches are in blocks too.
use crate::abi::layout::{InotifyState, feature, file_watch, inotify, told, watch_bit, watching};
use crate::abi::{Small, stored_as};
use crate::at;
use crate::bytes::Bytes;
use crate::ids::{BlockId, FileWatchId, InodeId, InotifyId, Node};
use crate::rows::{Cut, piece, row, row_at};
use crate::tables::files::WaitList;
use crate::word::{Named, OrZero, Word};

const WORD: u32 = 4;

row! {
    Inotify at inotify, inotify::WORDS, aligned 4 {
        state: Word<InotifyState> = STATE;
        /// The block with the oldest record, and where that begins.
        first: Word<OrZero<BlockId>> = FIRST;
        read_at: Word<u32> = READ_AT;
        /// The block with the newest one, and where the next one goes.
        last: Word<OrZero<BlockId>> = LAST;
        write_at: Word<u32> = WRITE_AT;
        blocks: Word<u32> = BLOCKS;
        /// Where the newest record begins, or 0. It is in the last block.
        newest: Word<u32> = NEWEST;
        /// Something found no room. From then on nothing is noted, until the reader has read all and was told.
        has_lost: Word<bool> = LOST;
        /// The number of its newest watch. None is used twice.
        number: Word<i32> = NUMBER;
        watches: Word<OrZero<FileWatchId>> = WATCHES;
        /// Counts up when there is something for the page.
        page_wake: Word<i32> = PAGE_WAKE;
        wait: WaitList = WAIT;
    }
}
/// The page finds the word there that it sleeps on.
impl Small for InotifyId {
    #[inline(always)]
    fn small(self) -> u32 {
        self.index()
    }
}
impl Inotify {
    /// Everything but the first word, which says whether anybody has it.
    #[inline(always)]
    pub(crate) fn all_but_state(&self) -> &Bytes {
        piece(self, WORD, inotify::WORDS - WORD)
    }
}
impl InotifyId {
    /// So many words have a bit for each.
    pub const WORDS: usize = InotifyId::MOST.div_ceil(u32::BITS) as usize;
    #[inline(always)]
    pub fn row(self) -> &'static Inotify {
        // SAFETY: every memory has `MAX_INOTIFY` rows there, and the number of one is below that.
        unsafe { row_at(feature::INOTIFY_BASE as u32 * WORD, self.index()) }
    }
}

row! {
    /// One watch on one file.
    FileWatch at file_watch, file_watch::WORDS, aligned 4 {
        /// Nobody when the row is free.
        owner: Word<OrZero<InotifyId>> = OWNER;
        number: Word<i32> = NUMBER;
        /// What it watches. One of `/proc` stands here too, but nobody tells what changes there.
        node: Word<OrZero<Node>> = INODE;
        mask: Word<Heard> = MASK;
        /// The next one whose file is on the same list.
        next_here: Word<OrZero<FileWatchId>> = NEXT_HERE;
        /// The next one of the same owner, or the next free row.
        next: Word<OrZero<FileWatchId>> = NEXT;
    }
}
/// What a watch hears of, and how.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct Heard(i32);
stored_as! { Heard: i32, Heard, |heard: Heard| heard.0; }
impl Heard {
    /// Of what a program asks, this stays with the watch.
    const KEPT: i32 =
        watch_bit::CHANGES | watch_bit::RECURSIVE | watch_bit::ONESHOT | watch_bit::EXCL_UNLINK;
    /// What a program only hears, and may ask for all the same. The last one is `IN_UNMOUNT`, and nothing is ever unmounted here.
    const TOLD: i32 = watch_bit::OVERFLOW | watch_bit::IGNORED | watch_bit::ISDIR | 0x2000;
    /// How a program asks.
    const HOW: i32 =
        watch_bit::ONLYDIR | watch_bit::DONT_FOLLOW | watch_bit::MASK_CREATE | watch_bit::MASK_ADD;
    #[inline(always)]
    pub fn from_program(mask: i32) -> Heard {
        Heard(mask & Heard::KEPT)
    }
    /// Whether a program may say this mask. As on Linux it may name no change at all, but not nothing, and no bit that nobody knows.
    #[inline(always)]
    pub fn takes(mask: i32) -> bool {
        mask != 0 && mask & !(Heard::KEPT | Heard::TOLD | Heard::HOW) == 0
    }
    #[inline(always)]
    pub fn and(self, more: Heard) -> Heard {
        Heard(self.0 | more.0)
    }
    /// One of the bits in `layout::told`, and `EXCL_UNLINK` with it when the file has no name any more. A watch that has this bit
    /// itself doesn't hear of such a file.
    #[inline(always)]
    pub fn hears(self, change: i32) -> bool {
        let both = self.0 & change;
        both != 0 && both & watch_bit::EXCL_UNLINK == 0
    }
    /// It is for all that is below its directory too.
    #[inline(always)]
    pub fn is_for_tree(self) -> bool {
        self.0 & watch_bit::RECURSIVE != 0
    }
    #[inline(always)]
    pub fn is_once(self) -> bool {
        self.0 & watch_bit::ONESHOT != 0
    }
    /// What `Head::watched` says for it. Everybody has to hear when a file is gone, because its row may be another one's then.
    #[inline(always)]
    pub fn wanted(self) -> i32 {
        self.0 & (watch_bit::CHANGES | watch_bit::RECURSIVE) | told::GONE
    }
}

/// The rows of the watches come in blocks, which are taken one after the other and given back together.
pub const BLOCK_ROWS: u32 = BlockId::BYTES / file_watch::WORDS;
const _: () = assert!(FileWatchId::MOST == feature::MAX_WATCH_BLOCKS as u32 * BLOCK_ROWS);
impl FileWatchId {
    /// The row, in a block that is there as long as the watch.
    #[inline(always)]
    pub fn row(self) -> &'static FileWatch {
        let block = watching().blocks().at(self.index() / BLOCK_ROWS).get();
        let Some(block) = block.filter(|block| block.index() < BlockId::count()) else {
            crate::broken(crate::Place::WatchWithoutBlock, self.index());
        };
        // SAFETY: the block is in the memory by the check, it is aligned as a page is, and it has `BLOCK_ROWS` rows.
        unsafe { row_at(block.bytes().place(), self.index() % BLOCK_ROWS) }
    }
    /// Which block its row is in, when it is the first one there.
    #[inline(always)]
    pub fn begins_block(self) -> Option<&'static Word<OrZero<BlockId>>> {
        if self.index().is_multiple_of(BLOCK_ROWS) {
            Some(watching().blocks().at(self.index() / BLOCK_ROWS))
        } else {
            None
        }
    }
}
row! {
    /// What all watches on files share.
    Watching at watching, watching::WORDS, aligned 4 {
        free: Word<OrZero<FileWatchId>> = FREE;
        /// So many rows were ever used.
        high: Word<u32> = HIGH;
        count: Word<u32> = COUNT;
        /// Under which names files were known that have none any more.
        names: Word<OrZero<BlockId>> = NAMES;
        blocks: [Word<OrZero<BlockId>>; feature::MAX_WATCH_BLOCKS as usize] = BLOCKS;
    }
}
#[inline(always)]
pub fn watching() -> &'static Watching {
    // SAFETY: every memory has this one there.
    unsafe { row_at(feature::WATCHING_BASE as u32 * WORD, 0) }
}
impl InodeId {
    /// Whether its row stays in memory, although nobody may have it open: a word with bits for several rows, and the bit of this
    /// one. Watches name a file by its row.
    #[inline(always)]
    pub fn stays(self) -> (&'static Word<u32>, u32) {
        let number = self.number() & at::inode_mask();
        // SAFETY: the page has looked that the place of a number which is cut with this mask is in the memory.
        let word = unsafe { row_at(at::stays(), number / u32::BITS) };
        (word, 1u32.wrapping_shl(number))
    }
}
/// The first watch on the files whose number ends like this one's.
#[inline(always)]
pub fn watches_near(node: Node) -> &'static Word<OrZero<FileWatchId>> {
    const { assert!(feature::WATCH_LISTS.count_ones() == 1) };
    // SAFETY: every memory has `WATCH_LISTS` words there, and the number is cut to that.
    unsafe {
        row_at(
            feature::WATCH_LIST_BASE as u32 * WORD,
            node.word() as u32 & (feature::WATCH_LISTS as u32 - 1),
        )
    }
}
