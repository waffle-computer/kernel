//! What names a row or a place in a table. Each table has a type of its own for that, and only that type leads to its rows.
//!
//! A number can come from a word that somebody else is changing, or from a program. So whoever makes one of these from a number
//! cuts it to the size of its table: a wrong number leads to a wrong row, and never out of the tables.
use crate::layout::{feature, group, kernel, proc_file, region, store};
use crate::word::Named;
use core::num::NonZeroU32;

const FILE_WATCH_BYTES: i32 = crate::layout::file_watch::WORDS as i32;

/// Ids of tables whose size never changes, where rows count from 0. Inside is one more, so that an `Option` is one register.
macro_rules! rows_of {
    ($($(#[$about:meta])* $Id:ident below $most:expr;)+) => {$(
        $(#[$about])*
        #[derive(Clone, Copy, PartialEq, Eq)]
        #[repr(transparent)]
        // Safety invariant: at least 1, and at most the number of rows.
        pub struct $Id(NonZeroU32);
        impl $Id {
            pub const MOST: u32 = $most as u32;
            /// The row with this number, cut to the size of the table.
            #[inline(always)]
            pub const fn at(index: u32) -> $Id {
                const { assert!($Id::MOST.is_power_of_two()) };
                $Id(NonZeroU32::MIN.saturating_add(index & ($Id::MOST - 1)))
            }
            /// The row's number.
            ///
            /// # Safety-usable invariant
            ///
            /// It is below `MOST`.
            #[inline(always)]
            pub fn index(self) -> u32 {
                self.0.get() - 1
            }
            /// The first `count` of them.
            #[inline(always)]
            pub fn first(count: u32) -> impl DoubleEndedIterator<Item = $Id> {
                (0..count).map($Id::at)
            }
        }
        impl Named for $Id {
            #[inline(always)]
            fn from_word(word: i32) -> Option<$Id> {
                if word == 0 { None } else { Some($Id::at((word as u32).wrapping_sub(1))) }
            }
            #[inline(always)]
            fn word(self) -> i32 {
                self.0.get() as i32
            }
        }
        /// Where a word always has one, it has the number of the row.
        impl crate::abi::stored::Stored for $Id {
            type Bits = i32;
            type Read = $Id;
            type Written = $Id;
            #[inline(always)]
            fn read(bits: i32) -> $Id {
                $Id::at(bits as u32)
            }
            #[inline(always)]
            fn bits(id: $Id) -> i32 {
                id.index() as i32
            }
        }
    )+};
}
rows_of! {
    /// A process or a thread.
    Slot below kernel::MOST_PROCS;
    /// An open file, which several descriptors may share.
    FileId below kernel::MAX_FILES;
    PipeId below kernel::MOST_PIPES;
    /// A block of data for a pipe or for the start of a program.
    BlockId below kernel::MOST_BLOCKS;
    WorkerId below kernel::MAX_WORKERS;
    TerminalId below kernel::MAX_TERMINALS;
    /// The memory of a program.
    MemoryId below kernel::MAX_MEMORIES;
    MemoryObjectId below region::MAX_MEMORY_OBJECTS;
    MemoryMapId below region::MAX_MEMORY_MAPS;
    /// A program of the system image.
    ProgramId below kernel::MAX_PROGRAMS;
    /// A command or an app that the page has started.
    AppId below feature::MAX_APPS;
    /// A descriptor of a process.
    Fd below kernel::MAX_FDS;
    EpollId below feature::MAX_EPOLLS;
    /// A file that an `epoll` watches.
    WatchId below feature::MAX_WATCHES;
    /// An `eventfd`.
    EventId below feature::MAX_EVENTS;
    /// A `timerfd`.
    TimerId below feature::MAX_TIMERS;
    /// A `signalfd`.
    SignalFileId below feature::MAX_SIGNAL_FILES;
    /// An open file that stands for a process.
    ProcessFileId below feature::MAX_PROCESS_FILES;
    SocketId below feature::MAX_SOCKETS;
    /// Somebody who hears of changes to files.
    InotifyId below feature::MAX_INOTIFY;
    /// One file that they watch.
    FileWatchId below feature::MAX_WATCH_BLOCKS * (kernel::BLOCK_BYTES / FILE_WATCH_BYTES);
    /// A part of the tree of names that is mounted. The first one is what a disk can save.
    VolumeId below store::MAX_VOLUMES;
    /// A FIFO that somebody has open.
    FifoId below feature::MAX_FIFOS;
    /// A lock on a file.
    LockId below feature::MAX_LOCKS;
    /// A part of a memory that several processes share, or what somebody has to do with one.
    GroupRowId below group::MOST_GROUP_ROWS;
}
impl WorkerId {
    /// The Worker for programs without the tables. No other one has this number.
    pub const LANES: WorkerId = WorkerId::at(kernel::LANES as u32);
}
impl Fd {
    /// What a program calls a descriptor. Nothing when no process can have that many.
    #[inline(always)]
    pub fn from_program(fd: i32) -> Option<Fd> {
        if (fd as u32) < Fd::MOST {
            Some(Fd::at(fd as u32))
        } else {
            None
        }
    }
}
/// Whoever can have the lock, and calls this module: a Worker for programs, the page, or the disk Worker. Each has an area of its
/// own. The last two have no row among the Workers, because nobody hands them a program or wakes them there. Inside is one more than
/// the number, as above.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
// Safety invariant: at least 1, and at most `MOST`.
pub struct Owner(NonZeroU32);
impl Owner {
    pub const MOST: u32 = kernel::DISK_OWNER as u32 + 1;
    pub const PAGE: Owner = Owner::at(kernel::PAGE_OWNER as u32);
    pub const DISK: Owner = Owner::at(kernel::DISK_OWNER as u32);
    /// The one with this number. A larger one than there is becomes the page.
    #[inline(always)]
    pub const fn at(number: u32) -> Owner {
        const {
            assert!(kernel::PAGE_OWNER as u32 == WorkerId::MOST);
            assert!(kernel::DISK_OWNER == kernel::PAGE_OWNER + 1);
        };
        let number = if number < Owner::MOST {
            number
        } else {
            kernel::PAGE_OWNER as u32
        };
        Owner(NonZeroU32::MIN.saturating_add(number))
    }
    /// Its number.
    ///
    /// # Safety-usable invariant
    ///
    /// It is below `MOST`.
    #[inline(always)]
    pub fn index(self) -> u32 {
        self.0.get() - 1
    }
    /// Its number as the lock has it, where 0 is nobody.
    #[inline(always)]
    pub fn word(self) -> i32 {
        self.0.get() as i32
    }
    /// The Worker, for what only those with programs do: starting them and having their memories. The other two have no business
    /// there.
    #[inline(always)]
    pub fn as_worker(self) -> WorkerId {
        if self.index() >= WorkerId::MOST {
            crate::trap();
        }
        WorkerId::at(self.index())
    }
}
impl Named for Owner {
    #[inline(always)]
    fn from_word(word: i32) -> Option<Owner> {
        NonZeroU32::new(word as u32).map(|word| Owner::at(word.get() - 1))
    }
    #[inline(always)]
    fn word(self) -> i32 {
        self.word()
    }
}
impl From<WorkerId> for Owner {
    #[inline(always)]
    fn from(worker: WorkerId) -> Owner {
        const { assert!(WorkerId::MOST <= Owner::MOST) };
        // Both count from 1 inside.
        Owner(worker.0)
    }
}

impl crate::abi::Small for Fd {
    #[inline(always)]
    fn small(self) -> u32 {
        self.index()
    }
}
impl crate::abi::Small for Slot {
    #[inline(always)]
    fn small(self) -> u32 {
        self.index()
    }
}
impl crate::abi::Small for BlockId {
    #[inline(always)]
    fn small(self) -> u32 {
        self.index()
    }
}
impl crate::abi::Small for MemoryId {
    #[inline(always)]
    fn small(self) -> u32 {
        self.index()
    }
}

/// Ids of the store's tables, where rows count from 1. A page chooses their sizes, so they are cut on the way to the row.
macro_rules! numbers_of {
    ($($(#[$about:meta])* $Id:ident)+) => {$(
        $(#[$about])*
        #[derive(Clone, Copy, PartialEq, Eq)]
        #[repr(transparent)]
        pub struct $Id(NonZeroU32);
        impl $Id {
            #[inline(always)]
            pub fn number(self) -> u32 {
                self.0.get()
            }
        }
        impl Named for $Id {
            #[inline(always)]
            fn from_word(word: i32) -> Option<$Id> {
                if word > 0 { NonZeroU32::new(word as u32).map($Id) } else { None }
            }
            #[inline(always)]
            fn word(self) -> i32 {
                self.0.get() as i32
            }
        }
    )+};
}
numbers_of! {
    /// A file, a directory or a link in the store.
    InodeId
    /// A name in a directory, or a piece of a long one.
    EntryId
    /// What the store knows of an open file.
    HandleId
    /// A page of bytes.
    PageId
}
impl InodeId {
    pub const ROOT: InodeId = match NonZeroU32::new(store::ROOT_INO as u32) {
        Some(number) => InodeId(number),
        None => panic!(),
    };
    /// A file of `/proc` has a number, and no row. Only `Node` meets one.
    #[inline(always)]
    fn is_computed(self) -> bool {
        self.number() >= store::COMPUTED as u32
    }
}

/// A file of `/proc`. It has no row: its number says which process it is about, and what about it. So it never means another
/// process later, as long as numbers of processes don't begin again.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
// Safety invariant: none. Any number leads to a process that is looked for, and to an entry that is cut to how many there are.
pub struct ProcId(NonZeroU32);
impl ProcId {
    const FIRST: u32 = store::COMPUTED as u32;
    /// So many files of a process have a number.
    pub const ENTRIES: u32 = proc_file::ENTRIES as u32;
    /// The root, which is an inode of the store. Only as the directory of a name does it have this number.
    pub const TOP: ProcId = match NonZeroU32::new(ProcId::FIRST) {
        Some(number) => ProcId(number),
        None => panic!(),
    };
    /// The numbers of processes that fit between `COMPUTED` and the end of a word.
    pub const PIDS: u32 = ProcId::FIRST / ProcId::ENTRIES;
    /// The file of a process, or of the machine when `pid` is 0. `about` says which one, and is cut to how many there are.
    /// Nothing for a process whose number has no room.
    #[inline(always)]
    pub fn new(pid: u32, about: u32) -> Option<ProcId> {
        const { assert!(ProcId::ENTRIES.is_power_of_two()) };
        if pid >= ProcId::PIDS {
            return None;
        }
        NonZeroU32::new(ProcId::FIRST + pid * ProcId::ENTRIES + about % ProcId::ENTRIES).map(ProcId)
    }
    #[inline(always)]
    pub fn number(self) -> u32 {
        self.0.get()
    }
    #[inline(always)]
    pub fn pid(self) -> u32 {
        self.number().wrapping_sub(ProcId::FIRST) / ProcId::ENTRIES
    }
    #[inline(always)]
    pub fn about(self) -> u32 {
        self.number() % ProcId::ENTRIES
    }
}
/// What a name leads to, or a handle: a row of the store, or a file of `/proc`, which has none.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Node {
    Stored(InodeId),
    Computed(ProcId),
}
impl Node {
    pub const ROOT: Node = Node::Stored(InodeId::ROOT);
}
impl Named for Node {
    #[inline(always)]
    fn from_word(word: i32) -> Option<Node> {
        InodeId::from_word(word).map(|inode| NodeWord(inode).node())
    }
    #[inline(always)]
    fn word(self) -> i32 {
        match self {
            Node::Stored(inode) => inode.word(),
            Node::Computed(file) => file.number() as i32,
        }
    }
}
/// A `Node` in one register, so that a result has room for something beside it.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct NodeWord(InodeId);
impl NodeWord {
    #[inline(always)]
    pub fn node(self) -> Node {
        if self.0.is_computed() {
            Node::Computed(ProcId(self.0.0))
        } else {
            Node::Stored(self.0)
        }
    }
}
impl From<Node> for NodeWord {
    #[inline(always)]
    fn from(node: Node) -> NodeWord {
        NodeWord(match node {
            Node::Stored(inode) => inode,
            Node::Computed(file) => InodeId(file.0),
        })
    }
}
