//! What one Worker has to itself in the shared memory: paths and bytes on their way in, results and bytes on their way out, and
//! the paths it remembers. No other Worker reads or writes it, and no program can reach it. A call uses it from its start to its
//! end and leaves nothing in it that a later one relies on, but for the paths, which say themselves how old they are.
use crate::abi::layout::{
    ActsAs, Errno, Wants, area, asked, facts, found, free_rows, kept, kernel, left, names_looked,
    outside_facts, pages_expected, pages_gone, program, taken_part, wanted,
};
use crate::abi::stored::Stored;
use crate::abi::times::{Milliseconds, Moment};
use crate::abi::{Answer, Numbered, REGISTERS, Refusal};
use crate::at;
use crate::bytes::Bytes;
use crate::ids::{
    EntryId, FileId, HandleId, InodeId, InotifyId, Node, Owner, PageId, ProgramId, Slot,
};
use crate::rows::{piece, row, row_at};
use crate::tables::files::FileFlags;
use crate::tables::processes::{Gid, Uid};
use crate::tables::store::OpenedBy;
use crate::word::{Named, OrZero, Own, Word};

pub const LONGEST_PATH: u32 = area::LONGEST_PATH;
/// So many bytes there are for each of the two paths, with what may be read and written behind them.
pub const PATH_ROOM: u32 = area::PATH_ROOM;
/// So many texts can wait.
pub const TRAIL: u32 = area::TRAIL_ROOM;
/// One change lets the readers of so many inodes wait at most.
pub const MOST_OPENED: u32 = area::OPENED_ROOM;
/// So many bytes go in or out in one step.
pub const STAGE_BYTES: u32 = area::STAGE_BYTES;
const _: () = assert!(STAGE_BYTES.is_power_of_two());
// A whole step of the registers may begin at the last byte of the stage. What it writes over then is nobody's.
const _: () = assert!(area::STAGE + STAGE_BYTES + REGISTERS <= area::KEPT);
// Each of the two masks for the search has a bit for every socket.
const _: () =
    assert!(area::SOCKET_MASK_WORDS * u32::BITS == crate::abi::layout::feature::MAX_SOCKETS as u32);

row! {
    Area at area, area::BYTES, aligned 8 {
        /// Results that do not fit into one register, for the function in front of the call to load and return.
        out: Found = OUT;
        reply: [Own<i32>; 4] = OUT;
        /// Behind the words of a reply: how long a child has run, in hundredths of a millisecond.
        child_time: Own<u64> = CHILD_TIME;
        pair: [Own<u64>; 2] = OUT;
        /// See `settle_loads`.
        fence: Own<i32> = FENCE;
        /// What JavaScript reads after a call with two answers, see `keep_more` in the core.
        more: Own<u32> = MORE;
        /// Where the rest begins that the first step of a long `read` leaves to the others, and how many bytes that has. It is
        /// `NO_FILE` for what has no places.
        position: Own<f64> = POSITION;
        rest: Own<u32> = REST;
        /// Where the bytes of a long write begin in the first of its pages, how many JavaScript has copied there, and the page
        /// where it goes on.
        held_from: Own<u32> = HELD_FROM;
        copied: Own<u32> = COPIED;
        copy_to: Own<OrZero<PageId>> = COPY_TO;
        /// What the disk Worker has to bring before the last call can be made, see `needs` in the core.
        need_of: Own<OrZero<InodeId>> = NEED_OF;
        need_first: Own<i32> = NEED_FIRST;
        need_count: Own<u32> = NEED_COUNT;
        /// How often a call of the page has asked for that, and the ticket of the save that it waits for, see `ask_disk` in the core.
        asked_before: Own<u32> = ASKED_BEFORE;
        asked_save: Own<i32> = ASKED_SAVE;
        /// For whom the page acts in its next call, and what it says about the paths, see `rights` in the core.
        acts_as: Own<ActsAs> = ACTS_AS;
        asked: [Asked; area::ASKED_ROOM as usize] = ASKED;
        /// Whether the last `open` has made the file. The page wants to know.
        has_made: Own<bool> = HAS_MADE;
        /// What a start has asked about the file of a program.
        program: Program = STAGE;
        /// What the page has asked about a file.
        facts: Facts = ASIDE;
        /// What the calls of the disk Worker say, each its own.
        taken_part: TakenPart = OUT;
        pages_gone: PagesGone = OUT;
        pages_expected: PagesExpected = OUT;
        free_rows: FreeRows = OUT;
        names_looked: NamesLooked = OUT;
        /// How long the text on the stage is.
        text_end: Own<u32> = TEXT_END;
        /// How much text of links this Worker has read that no program has paid for yet.
        linked: Own<u32> = LINKED;
        /// How many links the path of a call has led through so far, however often a walk begins for it.
        links: Own<u32> = LINKS;
        /// The texts that a walk goes on with later, the last one first.
        trail: [Waiting; TRAIL as usize] = TRAIL;
        /// The inodes whose readers wait for the change that this Worker makes, and how many, see `edit`.
        opened: [Own<OrZero<InodeId>>; MOST_OPENED as usize] = OPENED;
        opened_count: Own<u32> = OPENED_COUNT;
        /// What the end of that change has to do, as bits.
        at_end: Own<u32> = AT_END;
        /// How many pages this Worker has taken since the disk Worker has saved everything for the time that is said here.
        taken: Own<u32> = TAKEN;
        taken_since: Own<i32> = TAKEN_SINCE;
        /// What comes with the answers `LOOK_AT` and `LIMITED`.
        look_at: Own<Moment> = LOOK_AT;
        limit: Own<Milliseconds> = LIMIT;
        /// Which `epoll`s one change has asked for news so far, and which of them had some, a bit for each.
        epolls_asked: Own<u64> = EPOLLS_ASKED;
        epolls_with_news: Own<u64> = EPOLLS_WITH_NEWS;
        /// The thread whose call has an answer of the page, and is made again now. Nobody while it waits.
        asker: Own<OrZero<Slot>> = ASKER;
        /// What comes with the answer `FROM_PAGE`.
        wanted: Wanted = WANTED;
        /// The file in a folder of the computer that this Worker closed last and has not told the host. The other ones hang on it.
        /// Changes write it down as they do a word of the tables, so one that is taken back leaves nothing to tell.
        closed: Word<OrZero<FileId>> = CLOSED;
        /// The errno when the computer has lost something of such a file while it closed it, or 0. Only `close` looks at it.
        close_errno: Own<i32> = CLOSE_ERRNO;
        /// Where the paths of the call have come into a folder of the computer.
        left: [Left; area::LEFT_ROOM as usize] = LEFT;
        outside: OutsideFacts = OUTSIDE;
        /// A bit for each process that has to be woken once the lock is given back.
        wakes: [Own<u32>; kernel::MASK_WORDS as usize] = WAKES;
        /// Who else has to be, in the bits of `lock::beside`, and which watchers of the page.
        wakes_beside: Own<u32> = WAKES_BESIDE;
        wakes_watchers: [Own<u32>; InotifyId::WORDS] = WAKES_WATCHERS;
        /// No word of `wakes` from this one on has a bit. It is 0 only when there is nothing at all to do then.
        wakes_end: Own<u32> = WAKES_END;
        /// Hints: under which name a directory was found the last time.
        named: [Own<OrZero<EntryId>>; area::NAMES_KEPT as usize] = NAMED;
        /// The process that was woken first when several were woken at once the last time.
        first_woken: Own<u32> = FIRST_WOKEN;
        /// Sockets that a search for lost ones has seen, and those whose queues it still has to look at, a bit each.
        reached: [Own<u32>; area::SOCKET_MASK_WORDS as usize] = REACHED;
        pending: [Own<u32>; area::SOCKET_MASK_WORDS as usize] = PENDING;
    }
}
impl Owner {
    /// What this instance of the module has to itself. An instance is made for one owner, and nobody else calls it.
    #[inline(always)]
    pub fn area(self) -> &'static Area {
        Area::own()
    }
}
impl Area {
    /// The one of this instance.
    #[inline(always)]
    pub fn own() -> &'static Area {
        // SAFETY: whoever makes the instance has put a whole area there.
        unsafe { row_at(at::area(), 0) }
    }
    /// Where bytes wait on their way between a program and the tables. The part beside the program names a place on it by its
    /// distance from the start. It never learns an address.
    #[inline(always)]
    pub fn stage(&self) -> &Bytes {
        piece(self, area::STAGE, STAGE_BYTES)
    }
    /// 64 bytes of the stage. The place is cut to its size.
    #[inline(always)]
    pub fn staged(&self, offset: u32) -> &Bytes {
        piece(self, area::STAGE + (offset & (STAGE_BYTES - 1)), REGISTERS)
    }
    /// Where the calls of the disk Worker find what they are given, and put what they answer. It follows no paths, so this is in
    /// the place of those that others remember.
    #[inline(always)]
    pub fn disk_stage(&self) -> &Bytes {
        const {
            assert!(
                area::DISK_STAGE == area::KEPT
                    && area::DISK_STAGE + area::DISK_STAGE_BYTES <= area::WAKES
            )
        };
        piece(self, area::DISK_STAGE, area::DISK_STAGE_BYTES)
    }
    /// From a place on the stage or at its end to where this Worker's kept paths begin.
    #[inline(always)]
    pub(crate) fn behind_stage(&self, from: u32) -> &Bytes {
        piece(self, area::STAGE + from, area::KEPT - area::STAGE - from)
    }
    #[inline(always)]
    pub fn path(&self, side: Side) -> &Bytes {
        let first = match side {
            Side::First => area::PATHS,
            Side::Second => area::PATHS + area::PATH_ROOM,
        };
        piece(self, first, area::PATH_ROOM)
    }
    /// Room for the second text of a call, where no walk writes.
    #[inline(always)]
    pub fn aside(&self) -> &Bytes {
        piece(self, area::ASIDE, area::PATH_ROOM)
    }
    /// A path that this Worker remembers. The number is cut to how many there are.
    #[inline(always)]
    pub fn kept(&self, index: u32) -> &Kept {
        const COUNT: u32 = 1 << area::KEPT_BITS;
        const { assert!(area::KEPT + COUNT * area::KEPT_BYTES <= area::WAKES) };
        // SAFETY: the check above says that all of them are inside this area, and the number is below `COUNT`.
        unsafe {
            row_at(
                core::ptr::from_ref(self) as u32 + area::KEPT,
                index & (COUNT - 1),
            )
        }
    }
}
/// There is room for two paths: the one of a call, and what a link on its way says.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Side {
    First,
    Second,
}

row! {
    /// What the page says about a path of its call, or about the open file.
    Asked at asked, area::ASKED_BYTES, aligned 8 {
        /// The directory where it begins, when it has no slash.
        from: Own<OrZero<Node>> = FROM;
        /// Bits of `path_how`.
        how: Own<u32> = HOW;
        /// The file that has to have the last name, and the directory that it has to be in, or 0.
        file: Own<i32> = INO;
        volume: Own<i32> = VOLUME;
        parent: Own<i32> = PARENT;
        /// What `Head::moved` was when the page saw where `from` is.
        moved: Own<i32> = MOVED;
        /// What that file was then, or 0 where it may be different by now.
        size: Own<f64> = LENGTH;
        since: Own<i64> = SINCE;
        changed: Own<i64> = CHANGED;
        /// The directory that the last name of a rooted path is in.
        led: Own<OrZero<InodeId>> = LED;
        name_bytes: Own<u32> = NAME_BYTES;
    }
}
impl Asked {
    /// The name that the page has seen in the directory `parent`.
    #[inline(always)]
    pub fn name(&self) -> &Bytes {
        piece(self, asked::NAME, asked::WORDS - asked::NAME).part(0, self.name_bytes().get())
    }
}

row! {
    /// Where a path has come into a folder of the computer, or has left it again.
    Left at left, area::LEFT_BYTES, aligned 4 {
        /// The one that stands for the folder. Nothing when the path stays in the tables.
        directory: Own<OrZero<InodeId>> = DIRECTORY;
        /// The file in the folder where the path begins there, or `ticket::NO_TICKET`.
        from: Own<i32> = FROM;
        /// How many bytes are left of it.
        unread: Own<u32> = UNREAD;
        /// Why the second of two paths leads nowhere, or 0.
        errno: Own<i32> = ERRNO;
        /// The call wants to know what the file at `from` is called.
        wants_name: Own<bool> = WANTS_NAME;
        /// How many links the path has gone through.
        passed: Own<u32> = PASSED;
    }
}

row! {
    /// What the host asks about a call in a folder of the computer, or about a file that is open there.
    OutsideFacts at outside_facts, outside_facts::WORDS, aligned 4 {
        uid: Own<Uid> = UID;
        gid: Own<Gid> = GID;
        umask: Own<u32> = UMASK;
        /// The number of the folder's file system for programs.
        device: Own<i32> = DEVICE;
        /// How the open file was opened, and its type as Preview 1 counts them.
        flags: Own<FileFlags> = FILE_FLAGS;
        kind: Own<i32> = FILE_TYPE;
        /// The row of the file that a program has got last.
        file: Own<u32> = FILE_ROW;
    }
}

row! {
    /// What a start learns about the file of a program.
    Program at program, program::WORDS, aligned 8 {
        /// When its contents changed last.
        contents: Own<i64> = CONTENTS;
        size: Own<f64> = LENGTH;
        volume: Own<i32> = VOLUME;
        file: Own<i32> = INO;
        inode: Own<OrZero<InodeId>> = ROW;
        /// Nothing before the call has opened it.
        handle: Own<OrZero<HandleId>> = HANDLE;
        /// Whether its contents are in the system image or with the page.
        is_elsewhere: Own<bool> = IS_ELSEWHERE;
    }
}
impl Program {
    /// What stands for the contents while they are elsewhere.
    #[inline(always)]
    pub fn source(&self) -> &Bytes {
        piece(self, program::SOURCE, program::WORDS - program::SOURCE)
    }
}
impl From<Result<&'static Program, Refusal>> for Loaded {
    #[inline(always)]
    fn from(result: Result<&'static Program, Refusal>) -> Loaded {
        match result {
            Ok(program) => Loaded(core::ptr::from_ref(program) as i32),
            Err(refusal) => Loaded(Answer::from(refusal).number()),
        }
    }
}

row! {
    /// What the page learns about a file in one look. See `kernel/core/facts.ts` for what each of these says.
    Facts at facts, facts::WORDS, aligned 8 {
        found: Found = FOUND;
        contents: Own<i64> = CONTENTS;
        volume: Own<i32> = VOLUME;
        inode: Own<OrZero<InodeId>> = ROW;
        have: Own<u32> = HAVE;
        directory: Own<OrZero<InodeId>> = DIRECTORY;
        parent: Own<i32> = PARENT;
        user: Own<Uid> = USER;
        owner: Own<Uid> = OWNER;
        kept_by: Own<i32> = KEPT_BY;
        moved: Own<i32> = MOVED;
        name_bytes: Own<u32> = NAME_BYTES;
        name_at: Own<u32> = NAME_AT;
        text_bytes: Own<u32> = TEXT_BYTES;
    }
}
const _: () =
    assert!(facts::FOUND == 0 && found::WORDS == facts::CONTENTS && facts::WORDS <= PATH_ROOM);
impl Facts {
    /// What stands for the bytes while they are elsewhere.
    #[inline(always)]
    pub fn source(&self) -> &Bytes {
        piece(self, facts::SOURCE, facts::NAME - facts::SOURCE)
    }
    #[inline(always)]
    pub fn name(&self) -> &Bytes {
        piece(self, facts::NAME, facts::WORDS - facts::NAME)
    }
}

row! {
    /// What a part of a save has put onto the disk Worker's stage.
    TakenPart at taken_part, taken_part::WORDS, aligned 4 {
        /// So many words of records, from the start.
        records: Own<u32> = RECORDS;
        /// So many rows for its lists, from the end down.
        listed: Own<u32> = LISTED;
        /// The first page that has to be written. The others follow it.
        frozen: Own<OrZero<PageId>> = FROZEN;
    }
}
row! {
    /// Which pages have left memory.
    PagesGone at pages_gone, pages_gone::WORDS, aligned 4 {
        /// The one at which the call has looked last.
        hand: Own<u32> = HAND;
        /// So many of saved files have left.
        gone: Own<u32> = GONE;
        /// So many of files in memory could leave. They are on the stage.
        aside: Own<u32> = ASIDE;
        /// So many could leave, but somebody has asked for them and had no turn since.
        kept: Own<u32> = KEPT;
    }
}
row! {
    /// Which pages the disk Worker has to read.
    PagesExpected at pages_expected, pages_expected::WORDS, aligned 4 {
        /// The number of the file.
        file: Own<u32> = FILE_NUMBER;
        /// Where the first page is on disk. The others follow it there.
        block: Own<i32> = BLOCK;
        /// The page of the file's map that has to be there first, by its number in `layout::map_page`, or 0.
        map: Own<i32> = MAP;
    }
}

row! {
    /// How far the disk Worker has looked at the names of a directory that are in memory.
    NamesLooked at names_looked, names_looked::WORDS, aligned 4 {
        entry: Own<OrZero<EntryId>> = ENTRY;
        cookie: Own<i32> = COOKIE;
        /// None comes behind that one.
        is_over: Own<bool> = IS_OVER;
    }
}

row! {
    /// How many rows are free now, or were made free.
    FreeRows at free_rows, free_rows::WORDS, aligned 4 {
        /// For files.
        inodes: Own<u32> = INODES;
        /// For names and texts.
        entries: Own<u32> = ENTRIES;
    }
}
impl FreeRows {
    #[inline(always)]
    pub fn none(&self) -> &FreeRows {
        self.inodes().put(0);
        self.entries().put(0);
        self
    }
    #[inline(always)]
    pub fn add(&self, inodes: u32, entries: u32) {
        self.inodes().put(self.inodes().get() + inodes);
        self.entries().put(self.entries().get() + entries);
    }
}
mod waiting {
    pub const TEXT: u32 = 0;
    pub const PLACE: u32 = 4;
}
row! {
    /// A text that goes on behind a link, which is read first.
    Waiting at waiting, area::TRAIL_BYTES, aligned 4 {
        /// The link whose text it is, or nothing for the path itself.
        text: Own<OrZero<Node>> = TEXT;
        /// Where it goes on.
        place: Own<u32> = PLACE;
    }
}

row! {
    /// What a call needs that only the page or the system image has: a name that is missing in a directory, or the contents of a file.
    Wanted at wanted, wanted::WORDS, aligned 4 {
        what: Own<Wants> = WHAT;
        /// The directory, or the file whose contents they are.
        of: Own<OrZero<InodeId>> = DIRECTORY;
        /// The number of that one, which no other ever has.
        file: Own<i32> = FILE;
        /// Of the name, or the first word of what stands for the contents.
        hash: Own<u32> = HASH;
        /// Where the bytes of the name are in the memory. They stay there until the next call of this Worker.
        text: Own<u32> = TEXT;
        length: Own<u32> = LENGTH;
        /// The program that has these contents, once somebody has looked for it.
        program: Own<OrZero<ProgramId>> = PROGRAM;
    }
}
impl Wanted {
    /// All that stands for the contents.
    #[inline(always)]
    pub fn source(&self) -> &Bytes {
        piece(self, wanted::SOURCE, wanted::WORDS - wanted::SOURCE)
    }
}

row! {
    /// A path that was asked for before, and what came of it.
    Kept at kept, area::KEPT_BYTES, aligned 8 {
        version: Own<i32> = VERSION;
        start: Own<OrZero<Node>> = START;
        /// How long the path is, or 0 for nothing here.
        length: Own<u32> = LENGTH;
        /// Whether it holds when links are not followed, and when they are.
        holds: Own<u32> = HOLDS;
        led: Own<Led> = INO;
        uid: Own<Uid> = UID;
        gid: Own<Gid> = GID;
        /// The sequence word of the inode when `found` was read.
        seq: Own<i32> = SEQ;
        found: Found = FOUND;
        /// The name that the path ended with. See `Goal` in the core.
        name: Own<OpenedBy> = NAME;
    }
}
impl Kept {
    #[inline(always)]
    pub fn path(&self) -> &Bytes {
        piece(self, kept::PATH, kept::FOUND - kept::PATH)
    }
}
/// Where a path led.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Led {
    To(InodeId),
    Nowhere(Errno),
}
impl Stored for Led {
    type Bits = i32;
    /// Nothing before anything was remembered.
    type Read = Option<Led>;
    type Written = Led;
    #[inline(always)]
    fn read(bits: i32) -> Option<Led> {
        match InodeId::from_word(bits) {
            Some(inode) => Some(Led::To(inode)),
            None => Errno::from_number(bits.wrapping_neg()).map(Led::Nowhere),
        }
    }
    #[inline(always)]
    fn bits(led: Led) -> i32 {
        match led {
            Led::To(inode) => inode.word(),
            Led::Nowhere(errno) => -errno.number(),
        }
    }
}

row! {
    /// What `stat` tells, in the order in which it is returned.
    Found at found, found::WORDS, aligned 8 {
        file: Own<i32> = FILE;
        /// The volume, the type and the permissions, from the top.
        mode: Own<u32> = MODE;
        uid: Own<Uid> = UID;
        gid: Own<Gid> = GID;
        links: Own<u32> = LINKS;
        /// The number of a device. Of a file how many pages of it there are, because the others are holes.
        device_or_pages: Own<u32> = DEVICE_OR_PAGES;
        size: Own<i64> = SIZE;
        accessed: Own<i64> = ACCESSED;
        modified: Own<i64> = MODIFIED;
        changed: Own<i64> = CHANGED;
    }
}
const _: () = assert!(found::WORDS <= area::FENCE && kept::FOUND + found::WORDS <= kept::NAME);
/// Something that a function in front of a call loads from the Worker's area and returns in registers, see `lib.rs` of the core. A
/// negative one is an answer instead.
#[derive(Clone, Copy)]
#[repr(transparent)]
#[must_use]
pub struct Loaded(i32);
impl From<&'static Bytes> for Loaded {
    #[inline(always)]
    fn from(bytes: &'static Bytes) -> Loaded {
        Loaded(bytes.place() as i32)
    }
}
impl From<&'static [Own<i32>; 4]> for Loaded {
    #[inline(always)]
    fn from(reply: &'static [Own<i32>; 4]) -> Loaded {
        Loaded(reply.as_ptr() as i32)
    }
}
impl<T: Stored, const N: usize> From<Result<&'static [Own<T>; N], Refusal>> for Loaded {
    #[inline(always)]
    fn from(result: Result<&'static [Own<T>; N], Refusal>) -> Loaded {
        match result {
            Ok(words) => Loaded(words.as_ptr() as i32),
            Err(refusal) => Loaded(Answer::from(refusal).number()),
        }
    }
}
impl From<Result<&'static Found, Refusal>> for Loaded {
    #[inline(always)]
    fn from(result: Result<&'static Found, Refusal>) -> Loaded {
        match result {
            Ok(found) => Loaded(core::ptr::from_ref(found) as i32),
            Err(refusal) => Loaded(Answer::from(refusal).number()),
        }
    }
}
