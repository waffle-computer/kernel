//! Locks on files, and who waits for one.
use super::files::{InFolder, WaitList};
use super::processes::Pid;
use crate::abi::layout::{FileKind, LockKind, LockMode, feature, kernel, lock, lock_wait};
use crate::abi::{Numbered, stored_as};
use crate::ids::{FileId, LockId, Node, Slot};
use crate::rows::{row, row_at};
use crate::word::{Named, OrZero, Word};

const WORD: u32 = 4;

row! {
    /// A lock on some bytes of a file.
    Lock at lock, lock::WORDS, aligned 8 {
        /// Nothing in a free row.
        kind: Word<OrZero<LockKind>> = KIND;
        owner: Word<LockOwner> = OWNER;
        place: Word<OrZero<LockPlace>> = INODE;
        mode: Word<LockMode> = MODE;
        /// The first and the last byte.
        start: Word<i64> = START;
        end: Word<i64> = END;
    }
}
impl LockId {
    #[inline(always)]
    pub fn row(self) -> &'static Lock {
        // SAFETY: every memory has `MAX_LOCKS` rows there, and the number of a lock is below that.
        unsafe { row_at(feature::LOCK_BASE as u32 * WORD, self.index()) }
    }
}
impl Named for LockKind {
    #[inline(always)]
    fn from_word(word: i32) -> Option<LockKind> {
        LockKind::from_number(word)
    }
    #[inline(always)]
    fn word(self) -> i32 {
        self.number()
    }
}
impl Named for Pid {
    #[inline(always)]
    fn from_word(word: i32) -> Option<Pid> {
        if word == 0 { None } else { Some(Pid(word)) }
    }
    #[inline(always)]
    fn word(self) -> i32 {
        self.0
    }
}
/// The file that a lock is on: a number that is the same for everybody who has that file open.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct LockPlace(i32);
impl LockPlace {
    #[inline(always)]
    pub fn of_store(node: Node) -> LockPlace {
        LockPlace(node.word())
    }
    /// A file in a folder of the computer, by the number that the host has given it. Nothing when it has none yet.
    #[inline(always)]
    pub fn in_folder(file: InFolder) -> Option<LockPlace> {
        let number = file.number()?.get() as i32;
        Some(LockPlace::elsewhere(FileKind::Folder, number))
    }
    /// What isn't in the store, such as a pipe. `target` tells those of a kind apart. Both ends of a pipe are one file.
    #[inline(always)]
    pub fn elsewhere(kind: FileKind, target: i32) -> LockPlace {
        const KIND: u32 = 24;
        const { assert!(kernel::MOST_PIPES < 1 << KIND && feature::MAX_SOCKETS < 1 << KIND) };
        let kind = match kind {
            FileKind::PipeWrite => FileKind::PipeRead,
            other => other,
        };
        // Below 0, where no file of the store is.
        LockPlace(!(kind.number() << KIND | target))
    }
}
impl Named for LockPlace {
    #[inline(always)]
    fn from_word(word: i32) -> Option<LockPlace> {
        if word == 0 {
            None
        } else {
            Some(LockPlace(word))
        }
    }
    #[inline(always)]
    fn word(self) -> i32 {
        self.0
    }
}
/// Whose a lock is: a process or an open file, as its kind says.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct LockOwner(i32);
stored_as! { LockOwner: i32, LockOwner, |owner: LockOwner| owner.0; }
impl From<Pid> for LockOwner {
    #[inline(always)]
    fn from(pid: Pid) -> LockOwner {
        LockOwner(pid.0)
    }
}
impl From<FileId> for LockOwner {
    #[inline(always)]
    fn from(file: FileId) -> LockOwner {
        LockOwner(file.index() as i32)
    }
}
impl LockOwner {
    /// The process, when the kind says that it is one.
    #[inline(always)]
    pub fn pid(self) -> Pid {
        Pid(self.0)
    }
}

/// Who waits for a lock: a process, or an open file. One number tells all of them apart.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct Waiter(i32);
impl From<Pid> for Waiter {
    #[inline(always)]
    fn from(pid: Pid) -> Waiter {
        Waiter(pid.0)
    }
}
impl Waiter {
    #[inline(always)]
    pub fn of(kind: LockKind, owner: LockOwner) -> Waiter {
        match kind {
            LockKind::Process => Waiter(owner.0),
            // Below 0, where no process is.
            LockKind::Flock | LockKind::File => Waiter(!owner.0),
        }
    }
}
impl Named for Waiter {
    #[inline(always)]
    fn from_word(word: i32) -> Option<Waiter> {
        if word == 0 { None } else { Some(Waiter(word)) }
    }
    #[inline(always)]
    fn word(self) -> i32 {
        self.0
    }
}

row! {
    /// Which process a thread waits for, while it waits for a lock that a process has.
    LockWait at lock_wait, lock_wait::WORDS, aligned 4 {
        /// Whose lock it would be. Nothing while the thread waits for no process.
        waiter: Word<OrZero<Waiter>> = PID;
        blocker: Word<Pid> = BLOCKER;
    }
}
impl Slot {
    #[inline(always)]
    pub fn lock_wait(self) -> &'static LockWait {
        // SAFETY: every memory has `MOST_PROCS` of these there, and the number of a slot is below that.
        unsafe { row_at(feature::LOCK_WAIT_BASE as u32 * WORD, self.index()) }
    }
}
/// Who waits for a lock on this file, or on one of some others.
#[inline(always)]
pub fn waiters_of(place: LockPlace) -> &'static WaitList {
    const LISTS: u32 =
        feature::LOCK_WAIT_BASE as u32 * WORD + kernel::MOST_PROCS as u32 * lock_wait::WORDS;
    // SAFETY: every memory has `LOCK_LISTS` lists behind the last of those rows.
    unsafe { row_at(LISTS, place.0 as u32 % feature::LOCK_LISTS as u32) }
}
