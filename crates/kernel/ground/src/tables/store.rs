//! The file store: inodes, names, handles and pages. A page chooses the sizes of these tables when it starts, and makes sure that
//! a number which is cut to them stays inside the memory.
use crate::abi::layout::{
    Absent, DiskState, Durable, FileType, LoadState, ask, dentry, handle, head, inode, load, mount,
    name_hash, overflow, page, store,
};
use crate::abi::stored::Stored;
use crate::abi::{Numbered, stored_as};
use crate::at;
use crate::bytes::Bytes;
use crate::ids::{EntryId, FileId, HandleId, InodeId, Node, Owner, PageId, Slot};
use crate::lock::Quiet;
use crate::rows::{Cut, piece, row, row_at};
use crate::tables::processes::{Gid, Uid};
use crate::word::{Hint, Named, OrZero, Word};

const WORD: u32 = 4;
pub const PAGE_BYTES: u32 = store::PAGE_BYTES as u32;
pub const PAGE_WORDS: u32 = PAGE_BYTES / WORD;

row! {
    /// A file, a directory or a link. Some words mean one thing for a directory and another for the rest.
    Inode at inode, inode::WORDS, aligned 8 {
        mode: Word<Mode> = MODE;
        uid: Word<Uid> = UID;
        gid: Word<Gid> = GID;
        /// How many names it has.
        links: Word<u32> = NLINK;
        size: Word<f64> = SIZE;
        /// Times in nanoseconds.
        accessed: Word<i64> = ATIME;
        modified: Word<i64> = MTIME;
        changed: Word<i64> = CTIME;
        /// Odd while the row changes. Readers take no lock.
        seq: Word<i32> = SEQ;
        /// How many handles there are on it.
        opens: Word<u32> = OPENS;
        volume: Word<i32> = VOLUME;
        /// 0 when nothing of it has to be saved, or the next one that has, see `Head::dirty_inodes`. In a free row the next free one.
        dirty: Word<i32> = DIRTY;
        next_free: Word<OrZero<InodeId>> = DIRTY;
        /// The number that programs see, and whether it is on disk.
        file: Word<i32> = FILE;
        /// Of one that nothing names or holds any more: the next such one, see `Head::dying`.
        next_dying: Word<OrZero<InodeId>> = NEXT_DYING;

        // Of a directory

        first: Word<OrZero<EntryId>> = FIRST;
        last: Word<OrZero<EntryId>> = LAST;
        parent: Word<OrZero<InodeId>> = PARENT;
        count: Word<u32> = COUNT;
        /// Its names are on disk.
        is_absent: Word<bool> = ABSENT;
        absent: Word<Absent> = ABSENT;
        /// Of one that was removed: the number of the directory that it was in.
        above: Word<i32> = ABOVE;
        cookie: Word<i32> = COOKIE;
        /// The table of those of its names that are only on the disk: the page with the numbers of its pages, how many names are in it, and
        /// how many of its places are in use, with those that were given up.
        away: Word<OrZero<PageId>> = AWAY;
        away_count: Word<u32> = AWAY_COUNT;
        away_used: Word<u32> = AWAY_USED;

        // Of everything else

        /// When its bytes last changed.
        contents: Word<i64> = CONTENTS;
        aux: Word<i32> = AUX;
        /// What stands for the bytes of a file while they are elsewhere, as a long name has its own.
        source: Word<OrZero<EntryId>> = AUX;
        /// How many of its names are in memory.
        named: Word<u32> = NAMED;
        /// The first pages, then a page of more, and a page of such pages.
        direct: [Word<Place>; DIRECT_ROOM] = DIRECT;
        indirect: Word<Place> = INDIRECT;
        double: Word<Place> = DOUBLE;
        /// How many of its pages on disk still count, since it was cut.
        cut: Word<u32> = CUT;
        /// The text of a link, in pieces as a long name has them.
        text: Word<OrZero<EntryId>> = DIRECT;
    }
}
/// `INDIRECT` is behind the last one, and a number that is cut to a power of two may lead there.
const DIRECT_ROOM: usize = store::DIRECT_PAGES as usize + 1;
const _: () = assert!(inode::DIRECT + DIRECT_ROOM as u32 * WORD == inode::INDIRECT + WORD);
impl InodeId {
    #[inline(always)]
    pub fn row(self) -> &'static Inode {
        // SAFETY: the page has looked that a number which is cut with this mask leads to a place in the memory.
        unsafe { row_at(at::inodes(), self.number() & at::inode_mask()) }
    }
    /// The open file pins this slot between steps. Its next occupant samples
    /// the counter afresh, so neither reuse nor a disk save resets it.
    #[inline(always)]
    pub fn losses(self) -> &'static Word<u32> {
        const { assert!(store::INODE_LOSS_WORDS == 1) };
        // SAFETY: addressesOf supplies a nonzero word-aligned base and checks
        // that even the last masked index fits in the fixed shared memory.
        unsafe { row_at(at::losses(), self.number() & at::inode_mask()) }
    }
    /// The inode of a file that is open for its bytes. Nothing changes the type of a file while it is open.
    #[inline(always)]
    pub fn with_bytes(self, _: Quiet) -> InodeId {
        if !self.row().mode().get().is(FileType::File) {
            crate::broken(crate::Place::InodeOfWrongType, self.number());
        }
        self
    }
}
/// Where a page of a file is.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Place {
    /// Nowhere: it is all zeros.
    Hole,
    OnDisk,
    In(PageId),
}
impl Stored for Place {
    type Bits = i32;
    type Read = Place;
    type Written = Place;
    #[inline(always)]
    fn read(bits: i32) -> Place {
        match PageId::from_word(bits) {
            Some(page) => Place::In(page),
            None if bits == 0 => Place::Hole,
            None => Place::OnDisk,
        }
    }
    #[inline(always)]
    fn bits(place: Place) -> i32 {
        match place {
            Place::Hole => 0,
            Place::OnDisk => store::COLD_MAP,
            Place::In(page) => page.word(),
        }
    }
}

row! {
    /// A name in a directory.
    Entry at dentry, dentry::WORDS, aligned 4 {
        parent: Word<OrZero<InodeId>> = PARENT;
        child: Word<OrZero<InodeId>> = CHILD;
        hash: Word<u32> = HASH;
        /// How long the name is, with flags above that.
        length: Word<u32> = LENGTH;
        bucket_next: Word<OrZero<EntryId>> = BUCKET_NEXT;
        /// The next one in its directory, or of the free rows.
        next: Word<OrZero<EntryId>> = NEXT;
        previous: Word<OrZero<EntryId>> = PREVIOUS;
        cookie: Word<i32> = COOKIE;
        dirty: Word<i32> = DIRTY;
        /// The first piece of a name that is too long to be here.
        pieces: Word<OrZero<EntryId>> = NAME;
    }
}
row! {
    /// The same row when it has a piece of a long name.
    NamePiece at overflow, dentry::WORDS, aligned 4 {
        next: Word<OrZero<EntryId>> = NEXT;
    }
}
impl EntryId {
    #[inline(always)]
    pub fn row(self) -> &'static Entry {
        // SAFETY: the page has looked that a number which is cut with this mask leads to a place in the memory.
        unsafe { row_at(at::dentries(), self.number() & at::dentry_mask()) }
    }
    #[inline(always)]
    pub fn piece(self) -> &'static NamePiece {
        self.row().as_piece()
    }
}
impl Entry {
    #[inline(always)]
    pub fn as_piece(&self) -> &NamePiece {
        const { assert!(size_of::<Entry>() == size_of::<NamePiece>()) };
        const { assert!(align_of::<Entry>() == align_of::<NamePiece>()) };
        // SAFETY: both are nothing but cells of bytes, and the checks above say that they are as large and aligned the same.
        unsafe { &*core::ptr::from_ref(self).cast() }
    }
    /// Longer names are in pieces.
    pub const NAME_BYTES: u32 = dentry::WORDS - dentry::NAME;
    #[inline(always)]
    pub fn name(&self) -> &Bytes {
        piece(self, dentry::NAME, Entry::NAME_BYTES)
    }
    #[inline(always)]
    pub fn name_bytes(&self) -> u32 {
        self.length().get() & store::NAME_LENGTH as u32
    }
}
impl NamePiece {
    pub const BYTES: u32 = dentry::WORDS - overflow::NAME;
    #[inline(always)]
    pub fn bytes(&self) -> &Bytes {
        piece(self, overflow::NAME, NamePiece::BYTES)
    }
}
/// The names with the same hash begin here.
#[inline(always)]
pub fn bucket(parent: InodeId, hash: u32) -> &'static Word<OrZero<EntryId>> {
    let in_parent = spread(hash ^ parent.number().wrapping_mul(name_hash::WORD));
    // SAFETY: there are as many buckets as the mask says, and one more.
    unsafe { row_at(at::buckets(), in_parent & at::bucket_mask()) }
}
/// The same number, but with the high bits of it in the low ones too, which are all that a mask leaves.
#[inline(always)]
pub fn spread(hash: u32) -> u32 {
    let mixed = hash.wrapping_mul(name_hash::BUCKET);
    mixed ^ (mixed >> 15)
}

row! {
    /// What the store knows of an open file.
    Handle at handle, handle::WORDS, aligned 8 {
        /// The same word, for what may be a file of `/proc`.
        node: Word<OrZero<Node>> = INODE;
        flags: Word<i32> = FLAGS;
        owner: Word<HandleOwner> = OWNER;
        /// Whether it has a lock on the file.
        flock: Word<i32> = FLOCK;
        /// Of a directory: the name that its listing was at last, as a hint.
        dir_at: Word<i32> = DIR_AT;
        /// Of any other file of the store. A move passes it on.
        opened_by: Word<OpenedBy> = DIR_AT;
        /// Up to where a file of `/proc` has been read. A read from there goes on with the same text.
        text_at: Word<u32> = DIR_AT;
        next: Word<OrZero<HandleId>> = NEXT;
        position: Word<f64> = POSITION;
    }
}
/// By which name somebody has opened a file. It is nobody's when nothing has noted it.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct OpenedBy(i32);
impl OpenedBy {
    pub const UNKNOWN: OpenedBy = OpenedBy(0);
    /// The name is gone, also when the file has others.
    pub const REMOVED: OpenedBy = OpenedBy(store::NAME_REMOVED);
    #[inline(always)]
    pub fn is_removed(self) -> bool {
        self.0 & store::NAME_REMOVED != 0
    }
    /// The name, or only a hint for those who watch when that `is_removed`.
    #[inline(always)]
    pub fn name(self) -> Option<EntryId> {
        EntryId::from_word(self.0 & !store::NAME_REMOVED)
    }
    /// With a name that somebody has looked up, which changes nothing about whether the one it was opened by is gone.
    #[inline(always)]
    pub fn or_by(self, found: Option<EntryId>) -> OpenedBy {
        OpenedBy(self.0 & store::NAME_REMOVED | found.map_or(0, EntryId::word))
    }
}
impl From<EntryId> for OpenedBy {
    #[inline(always)]
    fn from(name: EntryId) -> OpenedBy {
        OpenedBy(name.word())
    }
}
stored_as! {
    OpenedBy: i32, OpenedBy, |by: OpenedBy| by.0;
}
/// Whose a handle is.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum HandleOwner {
    File(FileId),
    /// A Worker has it for itself, so whoever buries that closes it.
    Worker(Owner),
}
impl Stored for HandleOwner {
    type Bits = i32;
    type Read = Option<HandleOwner>;
    type Written = HandleOwner;
    /// Workers have the numbers that no row has.
    #[inline(always)]
    fn read(bits: i32) -> Option<HandleOwner> {
        match (bits as u32).checked_sub(FileId::MOST + 1) {
            Some(number) => Some(HandleOwner::Worker(Owner::at(number))),
            None => FileId::from_word(bits).map(HandleOwner::File),
        }
    }
    #[inline(always)]
    fn bits(owner: HandleOwner) -> i32 {
        match owner {
            HandleOwner::File(file) => file.word(),
            HandleOwner::Worker(worker) => FileId::MOST as i32 + worker.word(),
        }
    }
}
impl HandleId {
    /// A handle reached through a live file, never a number supplied by a caller.
    #[inline(always)]
    pub fn open_node(self, _: Quiet) -> Node {
        self.row()
            .node()
            .get()
            .unwrap_or_else(|| crate::broken(crate::Place::HandleWithoutNode, self.number()))
    }
    /// The same for a file of the store. One of `/proc` has a kind of its own at the descriptor.
    #[inline(always)]
    pub fn open_inode(self, quiet: Quiet) -> InodeId {
        match self.open_node(quiet) {
            Node::Stored(inode) => inode,
            Node::Computed(_) => crate::broken(crate::Place::HandleWithWrongNode, self.number()),
        }
    }
    /// The same for a file with bytes.
    #[inline(always)]
    pub fn open_bytes(self, quiet: Quiet) -> InodeId {
        self.open_inode(quiet).with_bytes(quiet)
    }

    /// Those of all open files.
    #[inline(always)]
    pub fn open() -> impl Iterator<Item = HandleId> {
        (1..head().handle_high().get() as i32)
            .filter_map(HandleId::from_word)
            .filter(|handle| !handle.row().node().is(None))
    }
    #[inline(always)]
    pub fn row(self) -> &'static Handle {
        // SAFETY: the page has looked that a number which is cut with this mask leads to a place in the memory.
        unsafe { row_at(at::handles(), self.number() & at::handle_mask()) }
    }
}
row! {
    /// What is known of a page of bytes.
    PageRow at page, page::WORDS, aligned 4 {
        /// The next free page. For one that has to be saved the next such one, see `Head::dirty_pages`.
        next: Word<OrZero<PageId>> = NEXT;
        next_dirty: Word<i32> = NEXT;
        /// Of the bits in `layout::page_state`. 0 when the disk has it or never will.
        state: Word<i32> = STATE;
        /// Whose it is, and which one, or a number of `layout::map_page` for one that says where others are.
        inode: Word<OrZero<InodeId>> = INODE;
        index: Word<i32> = INDEX;
        /// Where it is on disk.
        place: Word<i32> = PLACE;
        /// How often it was used, for the disk Worker, which chooses the pages that leave memory.
        used: Hint<i32> = USED;
        /// The next one that can be taken again, see `Head::page_again`, or that the same Worker holds.
        again: Word<OrZero<PageId>> = AGAIN;
    }
}
impl PageId {
    /// A torn number is cut to the last page.
    #[inline(always)]
    fn index(self) -> u32 {
        self.number().min(at::page_count() - 1)
    }
    #[inline(always)]
    pub fn row(self) -> &'static PageRow {
        // SAFETY: there is a row for each page, and the number is below how many there are.
        unsafe { row_at(at::page_table(), self.index()) }
    }
    #[inline(always)]
    pub fn bytes(self) -> &'static Bytes {
        // SAFETY: the number is below how many pages there are. The areas of the Workers follow behind all tables.
        unsafe { Bytes::at(at::page_area() + self.index() * PAGE_BYTES, PAGE_BYTES) }
    }
    /// The same page when it says where others are.
    #[inline(always)]
    pub fn map(self) -> &'static [Word<Place>; PAGE_WORDS as usize] {
        // SAFETY: as in `bytes`. A page is aligned, and any bits are a place.
        unsafe { row_at(at::page_area(), self.index()) }
    }
}
/// How many names the store has room for.
#[inline(always)]
pub fn entry_count() -> u32 {
    at::dentry_count()
}
/// How many pages the store has.
#[inline(always)]
pub fn page_count() -> u32 {
    at::page_count()
}

row! {
    /// A volume, and how many pages its files may have. The first one counts for all volumes in memory together.
    Mount at mount, mount::WORDS, aligned 4 {
        pages: Word<i32> = PAGES;
        limit: Word<i32> = LIMIT;
        /// How many of them say where others are. Only in the first row.
        maps: Word<i32> = MAPS;
        /// Not 0 when its pages count only here: it has the system's own files.
        own_room: Word<i32> = OWN_ROOM;
    }
}
#[inline(always)]
pub fn mount(volume: i32) -> &'static Mount {
    head().mounts().at(volume as u32)
}
row! {
    /// The words that there is one of for the whole store.
    Head at head, head::LOADS, aligned 8 {
        /// Who has the lock, see `lock`.
        lock: Word<i32> = LOCK;
        /// Who is changing something under the lock. Only TypeScript says so, and only in tests.
        at_work: Word<i32> = AT_WORK;
        /// How often a number was given to another Worker, and whether the one that has it now was told to stop.
        retired: [Word<i32>; store::MAX_WORKERS as usize] = RETIRED;
        /// Odd while a name changes, and while one is taken away or somebody may search less.
        names: Word<i32> = NAMES;
        moved: Word<i32> = MOVED;
        /// How many words are written down, see `undo`.
        undo: Word<i32> = UNDO;
        inode_free: Word<OrZero<InodeId>> = INODE_FREE;
        inode_high: Word<u32> = INODE_HIGH;
        entry_free: Word<OrZero<EntryId>> = DENTRY_FREE;
        entry_high: Word<u32> = DENTRY_HIGH;
        handle_free: Word<OrZero<HandleId>> = HANDLE_FREE;
        handle_high: Word<u32> = HANDLE_HIGH;
        page_free: Word<OrZero<PageId>> = PAGE_FREE;
        page_high: Word<u32> = PAGE_HIGH;
        /// How many pages are free.
        pages_left: Word<i32> = PAGES_LEFT;
        /// Replaced pages that are still on the list for the disk. Whoever needs one for a file on disk takes these first.
        page_again: Word<OrZero<PageId>> = PAGE_AGAIN;
        /// The first row that has to be saved.
        dirty_inodes: Word<i32> = DIRTY_INODES;
        dirty_entries: Word<i32> = DIRTY_DENTRIES;
        dirty_pages: Word<i32> = DIRTY_PAGES;
        dirty_page_count: Word<u32> = DIRTY_PAGE_COUNT;
        /// The first file that nothing names or holds any more. Its pages are freed step by step.
        dying: Word<OrZero<InodeId>> = DYING;
        /// What becomes of changes in the first volume.
        durable: Word<Durable> = DURABLE;
        disk_state: Word<DiskState> = DISK_IDLE;
        disk_wake: Word<i32> = DISK_WAKE;
        /// Whether a question has no answer because pages stay for others, see `PagesKept` in the core.
        is_room_awaited: Word<bool> = ROOM_AWAITED;
        is_disk_gone: Word<bool> = DISK_GONE;
        /// No further save can succeed, even if the disk Worker can still serve reads.
        has_failed: Word<bool> = FAILED;
        /// How often somebody has asked for everything to be saved, and up to which of these the disk Worker has done that.
        sync_want: Word<i32> = SYNC_WANT;
        sync_done: Word<i32> = SYNC_DONE;
        /// What went wrong the last time.
        sync_errno: Word<i32> = SYNC_ERRNO;
        is_committing: Word<bool> = COMMITTING;
        /// No other tab can take back what this one has found on the disk.
        is_marked: Word<bool> = MARKED;
        /// How many pages the disk Worker has room for, and how many of them it had free after it saved last. Of those the site may
        /// fill the ones that are available.
        disk_pages: Word<i32> = DISK_BLOCKS;
        disk_free: Word<i32> = DISK_FREE;
        disk_available: Word<i32> = DISK_AVAILABLE;
        /// How often something has happened after which the volume's file may not be the site's any more, and how many of these times the
        /// disk Worker has looked into. The page counts the first without the lock.
        file_doubts: Word<i32> = FILE_DOUBTS;
        doubts_settled: Word<i32> = DOUBTS_SETTLED;
        /// Why the disk takes no more than what is unsaved now, as an errno, or 0. And what `changes` said when it was tried last.
        full: Word<i32> = FULL;
        full_at: Word<i32> = FULL_AT;
        changes: Word<i32> = CHANGES;
        /// How often the disk Worker has saved everything.
        commits: Word<i32> = COMMITS;
        /// How many pages of files in memory it still keeps although nobody needs them.
        places_lost: Word<i32> = PLACES_LOST;
        /// The first page that each Worker has taken for a long write, see `held_pages`.
        held: [Word<OrZero<PageId>>; Owner::MOST.next_power_of_two() as usize] = HELD;
        /// The first one that the disk Worker has taken for the table of a directory, which it fills now.
        away_first: Word<OrZero<PageId>> = AWAY_FIRST;
        /// The first ones with what it has answered to those who list a directory, and the first that is kept for that.
        answers_first: Word<OrZero<PageId>> = ANSWERS_FIRST;
        answers_kept: Word<OrZero<PageId>> = ANSWERS_KEPT;
        /// The names of a directory that have come from the disk so far. No path leads to them yet, but they have rows, so each of these
        /// words is written down before it changes. Should the disk Worker be lost, somebody else can give them back.
        coming_first: Word<OrZero<EntryId>> = COMING_FIRST;
        coming_last: Word<OrZero<EntryId>> = COMING_LAST;
        /// Its names are all on its list, and are now put where a lookup finds them.
        coming_in: Word<OrZero<InodeId>> = COMING_IN;
        mounts: [Mount; store::MAX_VOLUMES as usize] = MOUNTS;
        next_file: Word<i32> = NEXT_FILE;
        next_memory_file: Word<u32> = NEXT_MEMORY_FILE;
        /// How many rows all files in memory have together, of the table of inodes and of that of names.
        memory_inodes: Word<i32> = MEMORY_INODES;
        memory_entries: Word<i32> = MEMORY_SLOTS;
        /// What somebody wants to hear of, as bits of `layout::told`.
        watched: Word<i32> = WATCHED;
        /// The time of the last change. Each one is later than all before it.
        /// None is missing when one goes unused.
        latest: Hint<i64> = LATEST;
    }
}
#[inline(always)]
pub fn head() -> &'static Head {
    // SAFETY: a page tells where it has put the head, which is in every memory and as large as the row says.
    unsafe { row_at(at::head(), 0) }
}
row! {
    /// A question to the disk Worker, which writes the answer here.
    Load at load, load::WORDS, aligned 4 {
        state: Word<LoadState> = STATE;
        inode: Word<OrZero<InodeId>> = INODE;
        first: Word<u32> = FIRST;
        count: Word<u32> = COUNT;
        errno: Word<i32> = ERRNO;
    }
}
row! {
    /// A question to the page. It is in the rest of the row for those to the disk.
    Ask at ask, load::WORDS, aligned 4 {
        /// Its number while there is no answer. Then 0, or the errno below 0 until the call is over.
        state: Word<i32> = STATE;
        /// The directory in which the name is missing, as `Inode::identity` has it.
        what: Word<i32> = WHAT;
        /// The hash of the name.
        name: Word<u32> = NAME;
    }
}
impl Slot {
    #[inline(always)]
    pub fn ask(self) -> &'static Ask {
        let row: *const Load = self.load();
        // SAFETY: both are the same words, of which any bits are a value, in cells. Both rows have `load::WORDS` and the same alignment.
        unsafe { &*row.cast() }
    }
    /// The one question that a process has at a time.
    #[inline(always)]
    pub fn load(self) -> &'static Load {
        // SAFETY: the head has one for each process there, behind those of the Workers. The number of a slot is below `MOST_PROCS`.
        unsafe {
            row_at(
                at::head() + head::LOADS,
                store::FIRST_PROCESS_LOAD as u32 + self.index(),
            )
        }
    }
}

impl Owner {
    /// For what it wants from the disk itself, and no process of it.
    #[inline(always)]
    pub fn load(self) -> &'static Load {
        // SAFETY: the head has one for each number that the lock can have, in front of those of the processes. None is above `MOST`.
        unsafe { row_at(at::head() + head::LOADS, self.word() as u32) }
    }
}
const _: () = assert!(Owner::MOST < store::FIRST_PROCESS_LOAD as u32);

/// The permissions of a file, with its type above them.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct Mode(u32);
stored_as! { Mode: i32, |bits: i32| Mode(bits as u32), |mode: Mode| mode.0 as i32; }
impl Mode {
    const TYPE: u32 = 16;
    /// Of a row that no file has.
    pub const FREE: Mode = Mode(0);
    #[inline(always)]
    pub fn new(kind: FileType, permissions: u32) -> Mode {
        Mode((kind as u32) << Mode::TYPE | permissions)
    }
    /// The word as the disk has it, which is also that of a row.
    #[inline(always)]
    pub fn saved(bits: u32) -> Mode {
        Mode(bits)
    }
    #[inline(always)]
    pub fn bits(self) -> u32 {
        self.0
    }
    /// Nothing for a row that is free, or just being written.
    #[inline(always)]
    pub fn kind(self) -> Option<FileType> {
        FileType::from_number((self.0 >> Mode::TYPE) as i32)
    }
    #[inline(always)]
    pub fn is(self, kind: FileType) -> bool {
        self.0 >> Mode::TYPE == kind as u32
    }
    #[inline(always)]
    pub fn has(self, flag: i32) -> bool {
        self.0 & flag as u32 != 0
    }
    /// The same file with these permissions. Whatever else the word says stays.
    #[inline(always)]
    pub fn permitting(self, permissions: u32) -> Mode {
        const ALL: u32 = store::PERMISSIONS as u32;
        Mode(self.0 & !ALL | permissions & ALL)
    }
    #[inline(always)]
    pub fn with(self, flag: i32) -> Mode {
        Mode(self.0 | flag as u32)
    }
    #[inline(always)]
    pub fn without(self, flag: i32) -> Mode {
        Mode(self.0 & !(flag as u32))
    }
}
