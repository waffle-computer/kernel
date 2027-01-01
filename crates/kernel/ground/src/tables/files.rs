//! Open files, pipes and terminals, and the lists of who waits for them.
use crate::abi::layout::{
    FileKind, access, fd_flag, file, folder_file, kernel, notices, pipe, wire,
};
use crate::abi::stored::Stored;
use crate::at;
use crate::bytes::Bytes;
use crate::ids::{
    BlockId, EpollId, EventId, FifoId, FileId, HandleId, InotifyId, Owner, PipeId, ProcessFileId,
    SignalFileId, Slot, SocketId, TerminalId, TimerId, WatchId, WorkerId,
};
use crate::lock::{Locked, Quiet};
use crate::rows::{Field, piece, row, row_at};
use crate::tables::global;
use crate::tables::processes::{Gid, Uid};
use crate::tables::store::Mode;
use crate::word::{Named, OrMinusOne, OrZero, Word};
use core::num::NonZeroU32;

const WORD: u32 = 4;

row! {
    /// An open file. Several descriptors may share it, also of several processes.
    File at file, file::WORDS, aligned 4 {
        /// A speculative read can see a free row or an undecodable word.
        kind: Word<FileKind> = KIND;
        refs: Word<u32> = REFS;
        flags: Word<FileFlags> = FLAGS;
        /// What it is open on: a handle of the store, a pipe, or whatever else its kind says. For the others it is the number of a row.
        target: Word<i32> = TARGET;
        handle: Word<OrZero<HandleId>> = TARGET;
        pipe: Word<PipeId> = TARGET;
        terminal: Word<TerminalId> = TARGET;
        event: Word<EventId> = TARGET;
        timer: Word<TimerId> = TARGET;
        signals: Word<SignalFileId> = TARGET;
        epoll: Word<EpollId> = TARGET;
        socket: Word<SocketId> = TARGET;
        inotify: Word<InotifyId> = TARGET;
        process: Word<ProcessFileId> = TARGET;
        fifo: Word<FifoId> = TARGET;
        /// Of a file in a folder that nobody has any more: the next one of which its Worker has not told the host yet.
        next_closed: Word<OrZero<FileId>> = TARGET;
        /// A device number, or 0.
        aux: Word<i32> = AUX;
        /// Of a file of `/proc`.
        text: Word<KeptText> = AUX;
        /// By what the host knows a file in a folder of the computer.
        ticket: Word<i32> = AUX;
        /// The handle on the name of a FIFO.
        name: Word<OrZero<HandleId>> = AUX;
        /// How often the other end of a FIFO had been opened when this one was. Whoever finds another number there has met somebody.
        others: Word<u32> = OWN;
        /// Of a file in a folder of the computer.
        in_folder: Word<InFolder> = OWN;
        /// Who made it. Only a pipe and a socket have this, in the place of `aux` and `others`.
        uid: Word<Uid> = UID;
        gid: Word<Gid> = GID;
        /// How many want to hear of it as long as it is open.
        watches: Word<u32> = WATCHES;
        mark: Word<i32> = MARK;
    }
}
impl File {
    /// Only for a file that is open for certain: under the lock, or one that the caller keeps.
    #[cold]
    #[inline(never)]
    pub fn broken(&self, place: crate::Place) -> ! {
        let base = kernel::FILE_BASE as u32 * WORD;
        let index = (self as *const File as u32 - base) / size_of::<File>() as u32;
        crate::broken(place, index)
    }
    /// With the lock a descriptor leads to an open file. Without it another Worker may end the process and close its files.
    #[inline(always)]
    pub fn open_kind(&self, _: Quiet) -> FileKind {
        match self.kind().get() {
            None | Some(FileKind::Free) => self.broken(crate::Place::InvalidOpenFileKind),
            Some(kind) => kind,
        }
    }
    /// A file of the store keeps its handle for as long as it is open.
    #[inline(always)]
    pub fn open_handle(&self, _: Quiet) -> HandleId {
        self.handle()
            .get()
            .unwrap_or_else(|| self.broken(crate::Place::FileWithoutHandle))
    }
    /// A FIFO keeps its name separately from the pipe that carries its bytes.
    #[inline(always)]
    pub fn fifo_name(&self, _: Quiet) -> HandleId {
        self.name()
            .get()
            .unwrap_or_else(|| self.broken(crate::Place::FileWithoutHandle))
    }
}
impl FileId {
    #[inline(always)]
    pub fn row(self) -> &'static File {
        // SAFETY: every memory has `MAX_FILES` rows there, and the number of an open file is below that.
        unsafe { row_at(kernel::FILE_BASE as u32 * WORD, self.index()) }
    }
    /// The one after it, and the first after the last.
    #[inline(always)]
    pub fn next(self) -> FileId {
        FileId::at(self.index() + 1)
    }
}
/// What the host says of a file in a folder of the computer: its type, and by which number locks know it. Once nobody has the file, this
/// says who tells the host so, and that is below 0.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct InFolder(i32);
crate::abi::stored_as! { InFolder: i32, |bits: i32| InFolder(bits), |said: InFolder| said.0; }
impl InFolder {
    /// `kind` is the type. The number is 0 when locks don't know the file.
    #[inline(always)]
    pub fn new(kind: i32, number: u32) -> InFolder {
        InFolder((kind as u32 & folder_file::TYPE | number << folder_file::NUMBER_SHIFT) as i32)
    }
    /// The type of the file, as Preview 1 counts them.
    #[inline(always)]
    pub fn kind(self) -> i32 {
        self.0 & folder_file::TYPE as i32
    }
    /// The same for everybody who has the file open, and for no other file that is open. Nothing while the computer is still opening it,
    /// and when no descriptor leads to it.
    #[inline(always)]
    pub fn number(self) -> Option<NonZeroU32> {
        NonZeroU32::new(self.0 as u32 >> folder_file::NUMBER_SHIFT)
    }
    /// Nobody has the file any more, and this one tells the host.
    #[inline(always)]
    pub fn told_by(teller: Owner) -> InFolder {
        InFolder(!(teller.index() as i32))
    }
    /// The same, whoever tells the host. The row is free once it has heard.
    #[inline(always)]
    pub fn is_untold(self) -> bool {
        self.0 < 0
    }
}
/// How a file was opened: what the program may do with it, and flags that `fcntl` changes.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct FileFlags(u32);
crate::abi::stored_as! { FileFlags: i32, |bits: i32| FileFlags(bits as u32), |flags: FileFlags| flags.0 as i32; }
impl FileFlags {
    /// It is only a name. Nothing can be read or written.
    pub const PATH_ONLY: FileFlags = FileFlags(kernel::FILE_PATH_ONLY as u32);
    /// It is a program that starts. Whoever may execute it needs no right to read it.
    pub const TO_RUN: FileFlags = FileFlags(0);
    /// `access` is of the numbers in `layout::access`.
    #[inline(always)]
    pub const fn new(flags: i32, access: i32, is_path_only: bool) -> FileFlags {
        let path_only = if is_path_only {
            kernel::FILE_PATH_ONLY
        } else {
            0
        };
        FileFlags((flags & kernel::FILE_FLAGS | access << kernel::FILE_ACCESS | path_only) as u32)
    }
    #[inline(always)]
    pub fn is_path_only(self) -> bool {
        self.0 & kernel::FILE_PATH_ONLY as u32 != 0
    }
    #[inline(always)]
    fn allows(self, wanted: i32) -> bool {
        !self.is_path_only() && self.0 >> kernel::FILE_ACCESS & wanted as u32 != 0
    }
    #[inline(always)]
    pub fn may_read(self) -> bool {
        self.allows(access::READ)
    }
    #[inline(always)]
    pub fn may_write(self) -> bool {
        self.allows(access::WRITE)
    }
    #[inline(always)]
    pub fn is_nonblocking(self) -> bool {
        self.0 & fd_flag::NONBLOCK as u32 != 0
    }
    /// A write is over when the disk has it.
    #[inline(always)]
    pub fn saves(self) -> bool {
        self.0 & wire::SAVING_FLAGS as u32 != 0
    }
    /// Of the bits in `layout::fd_flag`.
    #[inline(always)]
    pub fn flags(self) -> i32 {
        self.0 as i32 & kernel::FILE_FLAGS
    }
    /// The same open file with other flags.
    #[inline(always)]
    pub fn with(self, flags: i32) -> FileFlags {
        FileFlags(self.0 & !(kernel::FILE_FLAGS as u32) | (flags & kernel::FILE_FLAGS) as u32)
    }
    /// Of the bits in `layout::access`. One that is only a name may have some too.
    #[inline(always)]
    pub fn access(self) -> i32 {
        (self.0 >> kernel::FILE_ACCESS) as i32 & (access::READ | access::WRITE)
    }
}
/// What a descriptor says: which open file, and whether `exec` closes it.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct Descriptor(NonZeroU32);
impl Descriptor {
    #[inline(always)]
    pub fn new(file: FileId, closes_with_exec: bool) -> Descriptor {
        let flags = if closes_with_exec {
            kernel::FD_CLOEXEC
        } else {
            0
        };
        Descriptor(NonZeroU32::MIN.saturating_add(file.index()) | flags as u32)
    }
    #[inline(always)]
    pub fn file(self) -> FileId {
        FileId::at((self.0.get() & kernel::FD_FILE as u32).wrapping_sub(1))
    }
    /// The same descriptor, but `exec` keeps it.
    #[inline(always)]
    pub fn kept_by_exec(self) -> Descriptor {
        let bits = self.0.get() & !(kernel::FD_CLOEXEC as u32);
        Descriptor(NonZeroU32::new(bits).unwrap_or(NonZeroU32::MIN))
    }
    #[inline(always)]
    pub fn closes_with_exec(self) -> bool {
        self.0.get() & kernel::FD_CLOEXEC as u32 != 0
    }
    /// The same descriptor, but the host has opened it, see `is_of_host`.
    #[inline(always)]
    pub fn of_host(self) -> Descriptor {
        Descriptor(self.0 | kernel::FD_PREOPEN as u32)
    }
    /// The host has opened it, for paths that start at the root. It stays open with `exec`, whatever the program says.
    #[inline(always)]
    pub fn is_of_host(self) -> bool {
        self.0.get() & kernel::FD_PREOPEN as u32 != 0
    }
}
impl Named for Descriptor {
    #[inline(always)]
    fn from_word(word: i32) -> Option<Descriptor> {
        NonZeroU32::new(word as u32).map(Descriptor)
    }
    #[inline(always)]
    fn word(self) -> i32 {
        self.0.get() as i32
    }
}

/// What an open file of `/proc` keeps of its text between two reads, so that a program that reads it in pieces gets one text.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum KeptText {
    /// The next read makes it.
    Nothing,
    /// A read has come to its end, so the next one there gets nothing, however much there would be to say by now.
    Over,
    /// All of it, behind its length.
    In(BlockId),
}
impl Stored for KeptText {
    type Bits = i32;
    type Read = KeptText;
    type Written = KeptText;
    #[inline(always)]
    fn read(bits: i32) -> KeptText {
        match bits {
            0 => KeptText::Nothing,
            kernel::TEXT_OVER => KeptText::Over,
            _ => KeptText::In(BlockId::at(bits as u32 - 1)),
        }
    }
    #[inline(always)]
    fn bits(kept: KeptText) -> i32 {
        match kept {
            KeptText::Nothing => 0,
            KeptText::Over => kernel::TEXT_OVER,
            KeptText::In(block) => block.index() as i32 + 1,
        }
    }
}

/// Who waits for something: a bit for each thread, and the watches of `epoll` that want to hear of every change.
#[repr(C)]
pub struct WaitList {
    pub waiting: [Word<u32>; kernel::MASK_WORDS as usize],
    /// The first of them. Each names the one after it, see `WatchId::after_on`.
    pub watch: Word<OrZero<WatchId>>,
}
const _: () = assert!(size_of::<WaitList>() == kernel::LIST_WORDS as usize * WORD as usize);
// SAFETY: words, without anything between them.
unsafe impl Field for WaitList {}

/// A blocking call's wait site. A list address is compared for equality only.
/// A pending TCP connect identifies its socket by the bounded row number.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct WaitSite(i32);
crate::abi::stored_as! { WaitSite: i32, WaitSite, |site: WaitSite| site.0; }
impl WaitSite {
    pub const NONE: Self = Self(0);
    // Ordinary sites are word aligned. A local connect waits on the socket's list,
    // but unlike a send on that list it has a claim on this handshake's result.
    const CONNECT: u32 = 1;
    const STARTED: u32 = 3;
    pub const DISCONNECTED: Self = Self(2);
    /// Waits for the disk like the others there, but needs all pages that it has asked for at the same time.
    pub const PAGES_TOGETHER: Self = Self(6);

    #[inline(always)]
    pub fn connect(socket: SocketId, started: bool) -> Self {
        let tag = if started {
            Self::STARTED
        } else {
            Self::CONNECT
        };
        Self((socket.index() * WORD + tag) as i32)
    }

    #[inline(always)]
    pub fn started(self, socket: SocketId) -> bool {
        self == Self::connect(socket, true)
    }

    #[inline(always)]
    pub fn connecting(self) -> Option<SocketId> {
        let bits = self.0 as u32;
        (bits & Self::CONNECT != 0).then(|| SocketId::at(bits / WORD))
    }

    #[inline(always)]
    pub fn waits_on(self, list: &WaitList) -> bool {
        self == Self::of(list)
            || self
                .connecting()
                .is_some_and(|socket| Self::of(socket.row().wait()) == Self::of(list))
    }

    #[inline(always)]
    pub fn of(list: &WaitList) -> Self {
        Self(list.watch.place() as i32)
    }
}

/// How many words of a list this page uses.
#[inline(always)]
pub fn mask_words() -> u32 {
    at::mask_words()
}
/// How many of them have anybody who can wait. Each end of a thread takes its row off the count, and only a thread puts itself on
/// a list. So whoever has the lock finds nobody in the words behind these.
#[inline(always)]
pub fn words_in_use(_: Locked) -> u32 {
    global::proc_high().get().div_ceil(u32::BITS)
}

row! {
    Pipe at pipe, pipe::WORDS, aligned 8 {
        is_used: Word<bool> = STATE;
        readers: Word<u32> = READERS;
        writers: Word<u32> = WRITERS;
        /// How many bytes were ever written, and how many read. Both go around.
        head: Word<u32> = HEAD;
        tail: Word<u32> = TAIL;
        /// Where its bytes are. Without a block they are in its small ring.
        block: Word<OrMinusOne<BlockId>> = BLOCK;
        /// How many bytes it can hold. A power of two.
        bytes: Word<u32> = BYTES;
        /// The least room that a waiting writer needs, or 0 when none waits.
        need: Word<u32> = NEED;
        /// Who has seen last where the bytes are and is copying them now, if nobody has taken any out since. See `pipes::show`.
        shown: Word<OrZero<Owner>> = SHOWN;
        /// Who opens a deferred source when a reader first asks for input.
        source: Word<OrZero<Slot>> = SOURCE;
        read_wait: WaitList = READ_WAIT;
        write_wait: WaitList = WRITE_WAIT;
        /// Only anonymous pipes. A named FIFO has its own inode.
        accessed: Word<i64> = ACCESSED;
        modified: Word<i64> = MODIFIED;
        changed: Word<i64> = CHANGED;
        mode: Word<Mode> = MODE;
    }
}
const _: () = assert!(kernel::PIPE_BASE % 2 == 0);
impl PipeId {
    #[inline(always)]
    pub fn row(self) -> &'static Pipe {
        // SAFETY: every memory has `MOST_PIPES` rows there, and the number of a pipe is below that.
        unsafe { row_at(kernel::PIPE_BASE as u32 * WORD, self.index()) }
    }
    /// How many pipes this page can have.
    #[inline(always)]
    pub fn count() -> u32 {
        at::pipes()
    }
    /// Room that each pipe has without asking.
    #[inline(always)]
    pub fn small_ring(self) -> &'static Bytes {
        const BYTES: u32 = kernel::SMALL_PIPE_BYTES as u32;
        if self.index() >= PipeId::count() {
            crate::trap();
        }
        // SAFETY: a page tells where it has put one for each of its pipes. The areas of the Workers follow behind all tables.
        unsafe { Bytes::at(at::rings() + self.index() * BYTES, BYTES) }
    }
}
impl Pipe {
    /// Everything but the first word, which says whether anybody has it.
    #[inline(always)]
    pub(crate) fn all_but_used(&self) -> &Bytes {
        piece(self, WORD, pipe::WORDS - WORD)
    }
}
impl BlockId {
    pub const BYTES: u32 = kernel::BLOCK_BYTES as u32;
    #[inline(always)]
    pub fn count() -> u32 {
        at::blocks()
    }
    /// Who has it, or 0.
    #[inline(always)]
    pub fn owner(self) -> &'static Word<OrZero<BlockOwner>> {
        // SAFETY: every memory has a word for each of `MOST_BLOCKS` there, and the number of a block is below that.
        unsafe { row_at(kernel::BLOCK_BASE as u32 * WORD, self.index()) }
    }
    #[inline(always)]
    pub fn bytes(self) -> &'static Bytes {
        if self.index() >= BlockId::count() {
            crate::trap();
        }
        // SAFETY: a page tells where it has put its blocks. The areas of the Workers follow behind all tables.
        unsafe {
            Bytes::at(
                at::block_bytes() + self.index() * BlockId::BYTES,
                BlockId::BYTES,
            )
        }
    }
}
/// One number for each process, for each pipe and for each terminal, one for each Worker that was told to stop and may still write
/// into what its processes had, and one for whoever else has blocks.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct BlockOwner(NonZeroU32);
impl From<Slot> for BlockOwner {
    #[inline(always)]
    fn from(slot: Slot) -> BlockOwner {
        BlockOwner(NonZeroU32::MIN.saturating_add(slot.index()))
    }
}
impl From<PipeId> for BlockOwner {
    #[inline(always)]
    fn from(pipe: PipeId) -> BlockOwner {
        BlockOwner(NonZeroU32::MIN.saturating_add(kernel::MOST_PROCS as u32 + pipe.index()))
    }
}
impl From<TerminalId> for BlockOwner {
    #[inline(always)]
    fn from(terminal: TerminalId) -> BlockOwner {
        BlockOwner(NonZeroU32::MIN.saturating_add(kernel::MODULE_TAG as u32 - 1 + terminal.index()))
    }
}
impl From<WorkerId> for BlockOwner {
    #[inline(always)]
    fn from(gone: WorkerId) -> BlockOwner {
        const BEFORE: u32 = kernel::MOST_PROCS as u32 + PipeId::MOST;
        BlockOwner(NonZeroU32::MIN.saturating_add(BEFORE + gone.index()))
    }
}
impl From<InotifyId> for BlockOwner {
    #[inline(always)]
    fn from(inotify: InotifyId) -> BlockOwner {
        BlockOwner(NonZeroU32::MIN.saturating_add(notices::EVENTS_TAG as u32 - 1 + inotify.index()))
    }
}
impl BlockOwner {
    /// All watches on files together.
    pub const FILE_WATCHES: BlockOwner =
        BlockOwner(NonZeroU32::MIN.saturating_add(notices::ROWS_TAG as u32 - 1));
}
impl From<FileId> for BlockOwner {
    #[inline(always)]
    fn from(file: FileId) -> BlockOwner {
        BlockOwner(NonZeroU32::MIN.saturating_add(kernel::TEXT_TAG as u32 - 1 + file.index()))
    }
}
impl Named for BlockOwner {
    #[inline(always)]
    fn from_word(word: i32) -> Option<BlockOwner> {
        NonZeroU32::new(word as u32).map(BlockOwner)
    }
    #[inline(always)]
    fn word(self) -> i32 {
        self.0.get() as i32
    }
}
