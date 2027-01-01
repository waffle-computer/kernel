//! Free rows. Nobody looks at what is in one, but for the word that says that it is free. So whoever takes one writes down only
//! that word: an undo makes the row free again, and what was filled in doesn't matter then.
use crate::abi::layout::{FileKind, InotifyState, Life, MemoryState, ProcessState, SocketState};
use crate::abi::stored::Stored;
use crate::at;
use crate::ids::{
    EntryId, EpollId, EventId, FifoId, FileId, FileWatchId, GroupRowId, HandleId, InodeId,
    InotifyId, MemoryId, PageId, PipeId, ProcessFileId, SignalFileId, Slot, SocketId, TerminalId,
    TimerId, WatchId,
};
use crate::lock::{Locked, Quiet};
use crate::tables::events::{Epoll, Event, ProcessFile, SignalFile, Timer, Watch};
use crate::tables::fifos::Fifo;
use crate::tables::files::{File, Pipe};
use crate::tables::memory_groups::{GroupRow, UsedFor};
use crate::tables::notices::{FileWatch, Inotify};
use crate::tables::processes::{Memory, Process};
use crate::tables::sockets::Socket;
use crate::tables::store::{Entry, Handle, Inode, Mode, PageRow, head};
use crate::tables::terminals::Terminal;
use crate::undo::{Marked, Noted, Notes};
use crate::word::{Named, OrZero, Unnoted, Word, sealed};

/// Ids that lead to a row of this type.
pub trait Table: Copy + 'static {
    type Row;
    fn row(self) -> &'static Self::Row;
}
/// Ids of a table whose rows say themselves whether they are free.
pub trait HasState: Table {
    fn is_free(self) -> bool;
}
macro_rules! tables {
    ($($Id:ident: $Row:ident;)+) => {$(
        impl Table for $Id {
            type Row = $Row;
            #[inline(always)]
            fn row(self) -> &'static $Row {
                $Id::row(self)
            }
        }
    )+};
}
tables! {
    Slot: Process;
    FileId: File;
    PipeId: Pipe;
    SocketId: Socket;
    TerminalId: Terminal;
    FifoId: Fifo;
    MemoryId: Memory;
    InodeId: Inode;
    EntryId: Entry;
    HandleId: Handle;
    EventId: Event;
    TimerId: Timer;
    SignalFileId: SignalFile;
    ProcessFileId: ProcessFile;
    EpollId: Epoll;
    WatchId: Watch;
    InotifyId: Inotify;
    FileWatchId: FileWatch;
    PageId: PageRow;
    GroupRowId: GroupRow;
}
impl HasState for Slot {
    /// A Worker that was told to stop may still write where its last process was. And somebody still has to say that the runner of
    /// its last program is gone, which has its number here.
    #[inline(always)]
    fn is_free(self) -> bool {
        let row = self.row();
        row.state().is(ProcessState::Free) && row.held_by().is(None) && row.runner().is(None)
    }
}
impl HasState for FileId {
    #[inline(always)]
    fn is_free(self) -> bool {
        self.row().kind().is(FileKind::Free)
    }
}
impl HasState for WatchId {
    #[inline(always)]
    fn is_free(self) -> bool {
        self.row().epoll().is(None)
    }
}
/// Tables whose rows say with their first word whether they are used.
macro_rules! used {
    ($($Id:ident)+) => {$(
        impl HasState for $Id {
            #[inline(always)]
            fn is_free(self) -> bool {
                !self.row().is_used().get()
            }
        }
        impl Fresh<$Id> {
            /// Makes everything zero but what says that it is free.
            #[inline(always)]
            pub fn clear(self, _: Quiet) {
                self.0.row().all_but_used().clear();
            }
        }
    )+};
}
used! { PipeId TerminalId EventId TimerId SignalFileId EpollId }
impl HasState for SocketId {
    #[inline(always)]
    fn is_free(self) -> bool {
        self.row().state().is(SocketState::Free)
    }
}
impl HasState for FifoId {
    #[inline(always)]
    fn is_free(self) -> bool {
        self.row().inode().is(None)
    }
}
impl HasState for MemoryId {
    /// Nobody has made a memory with this number yet.
    #[inline(always)]
    fn is_free(self) -> bool {
        self.row().state().is(MemoryState::None)
    }
}
impl HasState for GroupRowId {
    #[inline(always)]
    fn is_free(self) -> bool {
        self.row().used_for().is(UsedFor::NOTHING)
    }
}

/// A row that was free when this change began.
#[derive(Clone, Copy)]
pub struct Fresh<Id>(Id);
impl<Id: HasState> Fresh<Id> {
    /// The row, if it is free.
    #[inline(always)]
    pub fn of(_: Quiet, id: Id) -> Option<Fresh<Id>> {
        if id.is_free() { Some(Fresh(id)) } else { None }
    }
}
impl<Id: Table> Fresh<Id> {
    #[inline(always)]
    pub fn id(self) -> Id {
        self.0
    }
    /// A field of it, to be filled in, as in `pipe.field(Pipe::readers)`.
    #[inline(always)]
    pub fn field<T: Stored>(
        self,
        of: impl FnOnce(&'static Id::Row) -> &'static Word<T>,
    ) -> Unread<T> {
        Unread(of(self.0.row()))
    }
}
impl HasState for InotifyId {
    #[inline(always)]
    fn is_free(self) -> bool {
        self.row().state().is(InotifyState::Free)
    }
}
impl HasState for ProcessFileId {
    #[inline(always)]
    fn is_free(self) -> bool {
        self.row().life().is(Life::None)
    }
}
impl Fresh<ProcessFileId> {
    /// Makes everything zero but what says that it is free.
    #[inline(always)]
    pub fn clear(self, _: Quiet) {
        self.0.row().all_but_used().clear();
    }
}
impl Fresh<InotifyId> {
    /// Makes everything zero but what says that it is free.
    #[inline(always)]
    pub fn clear(self, _: Quiet) {
        self.0.row().all_but_state().clear();
    }
}
impl Fresh<SocketId> {
    /// Makes everything zero but what says that it is free.
    #[inline(always)]
    pub fn clear(self, _: Quiet) {
        self.0.row().all_but_state().clear();
    }
}
impl Fresh<MemoryId> {
    /// Makes everything zero but what says that it is free.
    #[inline(always)]
    pub fn clear(self, _: Quiet) {
        self.0.row().all_but_state().clear();
    }
}
impl Fresh<Slot> {
    /// Makes everything zero but what says that it is free, and the wake word, which never goes back.
    #[inline(always)]
    pub fn clear(self, _: Quiet) {
        let row = self.0.row();
        row.before_wake().clear();
        row.after_wake(row.fd_high().get()).clear();
    }
}
impl WatchId {
    /// The places of the watches after and before it on the list of those that have something to tell. Nobody looks at them while
    /// it isn't on that list. Nothing when it is.
    #[inline(always)]
    pub fn neighbours(self, _: Quiet) -> Option<Neighbours> {
        let row = self.row();
        if row.is_ready().get() {
            return None;
        }
        Some(Neighbours {
            after: Unread(row.ready_after()),
            before: Unread(row.ready_before()),
        })
    }
}
#[derive(Clone, Copy)]
pub struct Neighbours {
    pub after: Unread<OrZero<WatchId>>,
    pub before: Unread<OrZero<WatchId>>,
}
/// A field of a row that is free, or one that nobody looks at for another reason.
pub struct Unread<T: Stored>(&'static Word<T>);
impl<T: Stored> Clone for Unread<T> {
    #[inline(always)]
    fn clone(&self) -> Self {
        *self
    }
}
impl<T: Stored> Copy for Unread<T> {}
impl<T: Stored> Unread<T> {
    #[inline(always)]
    pub(crate) fn of(word: &'static Word<T>) -> Unread<T> {
        Unread(word)
    }
}
impl<T: Stored> sealed::Sealed for Unread<T> {}
impl<T: Stored> Unnoted for Unread<T> {
    type What = T;
    #[inline(always)]
    fn word(self) -> &'static Word<T> {
        self.0
    }
}

// The tables of the store keep their free rows on a list, and rows past the high mark were never used.

/// Ids of a table that has such a list.
pub trait Listed: Named + Table {
    /// The first free row.
    fn list() -> &'static Word<OrZero<Self>>;
    fn high() -> &'static Word<u32>;
    /// How many rows there are.
    fn count() -> u32;
    /// The free row after this one.
    fn next(self) -> &'static Word<OrZero<Self>>;
    /// Stops when somebody has the row, before two have it. Not every table can tell: a long name goes over the word of an entry that
    /// would say it, and an undo leaves it there. A page has no such word.
    #[inline(always)]
    fn expect_free(self) {}
}
impl InodeId {
    /// One branch for both words. With one for each, making a file and removing it took about 4% longer in JavaScriptCore.
    #[inline(always)]
    fn expect_no_file(self) {
        let row = self.row();
        let is_taken = !row.mode().is(Mode::FREE) | !row.opens().is(0);
        if is_taken {
            crate::broken(crate::Place::InodeNotFree, self.number());
        }
    }
}
impl HandleId {
    #[inline(always)]
    fn expect_no_node(self) {
        if !self.row().node().is(None) {
            crate::broken(crate::Place::HandleNotFree, self.number());
        }
    }
}
macro_rules! listed {
    ($($Id:ident: $list:ident $high:ident $count:ident $next:ident $($expect:ident)?;)+) => {$(
        impl Listed for $Id {
            #[inline(always)]
            fn list() -> &'static Word<OrZero<$Id>> {
                head().$list()
            }
            #[inline(always)]
            fn high() -> &'static Word<u32> {
                head().$high()
            }
            #[inline(always)]
            fn count() -> u32 {
                at::$count()
            }
            #[inline(always)]
            fn next(self) -> &'static Word<OrZero<$Id>> {
                $Id::row(self).$next()
            }
            $(
                #[inline(always)]
                fn expect_free(self) {
                    self.$expect();
                }
            )?
        }
    )+};
}
listed! {
    InodeId: inode_free inode_high inode_count next_free expect_no_file;
    EntryId: entry_free entry_high dentry_count next;
    HandleId: handle_free handle_high handle_count next expect_no_node;
    PageId: page_free page_high page_count next;
}

/// The first free row of such a table, and what taking it changes.
#[derive(Clone, Copy)]
pub struct Free<Id> {
    pub id: Id,
    from: &'static Word<i32>,
    next: i32,
}
impl<Id: Listed> Free<Id> {
    #[inline(always)]
    pub fn find(quiet: Quiet) -> Option<Free<Id>> {
        let free = Free::<Id>::first(quiet)?;
        free.id.expect_free();
        Some(free)
    }
    #[inline(always)]
    fn first(_: Quiet) -> Option<Free<Id>> {
        if let Some(id) = Id::list().get() {
            return Some(Free {
                id,
                from: Id::list().raw(),
                next: id.next().raw().get(),
            });
        }
        let high = Id::high().raw();
        let number = high.get();
        if number as u32 >= Id::count() {
            return None;
        }
        Id::from_word(number).map(|id| Free {
            id,
            from: high,
            next: number + 1,
        })
    }
    #[inline(always)]
    pub fn fresh(self) -> Fresh<Id> {
        Fresh(self.id)
    }
    /// Writes down that it is free.
    #[inline(always)]
    pub fn note(self, notes: &mut Notes) -> Taking {
        Taking {
            from: notes.note(self.from),
            next: self.next,
        }
    }
    /// Takes it now.
    #[inline(always)]
    pub fn take(self, locked: Locked) -> Fresh<Id> {
        locked.set(self.from, self.next);
        Fresh(self.id)
    }
}
/// A free row that can be taken now.
#[derive(Clone, Copy)]
pub struct Taking {
    from: Noted<'static, i32>,
    next: i32,
}
impl Taking {
    #[inline(always)]
    pub fn take(self, marked: Marked) {
        marked.put(self.from, self.next);
    }
}
/// Whether so many rows are free.
#[inline(always)]
pub fn has_free<Id: Listed>(_: Quiet, count: u32) -> bool {
    let unused = Id::count() - Id::high().get();
    unused >= count || is_listed::<Id>(count - unused)
}
#[inline(always)]
fn is_listed<Id: Listed>(count: u32) -> bool {
    let mut free = Id::list().get();
    for _ in 1..count {
        free = free.and_then(|id| id.next().get());
    }
    free.is_some()
}
