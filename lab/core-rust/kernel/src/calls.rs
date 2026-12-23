//! What the part beside each program calls. `caller` is the slot of a thread, and its Worker's number above that. Every answer that
//! is negative is an errno, and `NOT_HERE` sends the call through TypeScript, with nothing changed.
use crate::area::{Area, LONGEST_PATH};
use crate::change::head;
use crate::files::{self, Wanted, handle_row};
use crate::layout::{file, file_kind, handle, head, kernel, kernel_errno as errno, proc, signal, store, store_errno};
use crate::path::{NOT_HERE, SLASH, Who};
use crate::stat::{Head64, Question, stat};
use crate::table::*;
use core::arch::wasm32::{u8x16_extract_lane, v128};

pub const SLOT_BITS: u32 = 16;
pub const SLOT: u32 = (1 << SLOT_BITS) - 1;
const AT_CWD: i32 = -2;
const PROCS: At = kernel::PROC_BASE as u32 * 4;
const FILES: At = kernel::FILE_BASE as u32 * 4;
pub const FD_BYTES: u32 = 4;
const UNCATCHABLE: i32 = 1 << signal::KILL | 1 << signal::STOP;

/// What `mask` does with the bits. The first three are POSIX's.
mod how {
    pub const BLOCK: i32 = 0;
    pub const UNBLOCK: i32 = 1;
    pub const SET: i32 = 2;
}

#[derive(Clone, Copy)]
pub struct Caller {
    /// The row of its process, which has the descriptors, the directory and the user.
    pub process: At,
    /// Its own row, with its signal mask. For the first thread of a process both are the same.
    pub thread: At,
    pub worker: u32,
}
impl Caller {
    #[inline(always)]
    pub fn of(caller: u32) -> Caller {
        let thread = process_row(caller & SLOT);
        Caller { process: process_row(get(thread + proc::HOME) as u32), thread, worker: caller >> SLOT_BITS }
    }
    /// The descriptor's word, or 0.
    #[inline(always)]
    pub fn descriptor(self, fd: i32) -> i32 {
        if fd as u32 >= kernel::MAX_FDS as u32 { 0 } else { get(self.process + proc::FDS + fd as u32 * FD_BYTES) }
    }
    /// The inode of the directory where a relative path starts, or a negative errno.
    #[inline(always)]
    fn start(self, directory: i32) -> i32 {
        // Another thread may close it, so TypeScript holds it for the time of the call.
        if directory != AT_CWD && get(self.process + proc::THREADS) != 0 {
            return NOT_HERE;
        }
        let number = if directory == AT_CWD { get(self.process + proc::CWD) } else { self.descriptor(directory) & kernel::FD_FILE };
        if number == 0 {
            return -errno::BADF;
        }
        let row = file_row(number - 1);
        if !is_stored(get(row + file::KIND)) {
            return -errno::NOTDIR;
        }
        let ino = get(handle_row(get(row + file::OBJECT)) + handle::INODE);
        // In `/proc`.
        if ino >= store::COMPUTED { NOT_HERE } else { ino }
    }
}
#[inline(always)]
pub fn process_row(slot: u32) -> At {
    PROCS + (slot & (kernel::MOST_PROCS as u32 - 1)) * proc::WORDS
}
#[inline(always)]
pub fn file_row(number: i32) -> At {
    FILES + (number as u32 & (kernel::MAX_FILES as u32 - 1)) * file::WORDS
}
#[inline(always)]
pub fn is_stored(kind: i32) -> bool {
    kind >= file_kind::REGULAR && kind < kernel::FIRST_ADDED_KIND
}
/// A piece of a path that is longer than 64 bytes, before the call that uses it.
#[unsafe(no_mangle)]
pub extern "C" fn piece(caller: u32, index: u32, a: v128, b: v128, c: v128, d: v128) {
    let place = index % (crate::layout::area::PATH_BYTES / 64);
    Head64(a, b, c, d).put(Area::of(caller >> SLOT_BITS).path() + place * 64);
}

/// What was asked about a path, or a negative errno as the start.
#[inline(always)]
fn question(me: Caller, directory: i32, follow: bool, bytes: u32, path: Head64) -> Question {
    let first = u8x16_extract_lane::<0>(path.0);
    let start = if bytes == 0 {
        -store_errno::NOENT
    } else if bytes > LONGEST_PATH {
        -store_errno::NAMETOOLONG
    } else if first == SLASH {
        store::ROOT_INO
    } else {
        me.start(directory)
    };
    Question { area: Area::of(me.worker), who: Who::of(me.process), start, bytes, follow, path: path.cut(bytes) }
}

/// Where the fields are, or a negative answer.
#[unsafe(no_mangle)]
pub extern "C" fn stat_into(caller: u32, directory: i32, follow: i32, bytes: u32, a: v128, b: v128, c: v128, d: v128) -> i32 {
    let asked = question(Caller::of(caller), directory, follow != 0, bytes, Head64(a, b, c, d));
    if asked.start < 0 { asked.start } else { stat(asked) }
}

/// `how` has the access in its lowest two bits, then whether to follow links, then from bit 8 on the flags of the descriptor.
#[unsafe(no_mangle)]
pub extern "C" fn open(caller: u32, directory: i32, flags: i32, how: i32, mode: i32, bytes: u32, a: v128, b: v128, c: v128, d: v128) -> i32 {
    let me = Caller::of(caller);
    let asked = question(me, directory, how & FOLLOW != 0, bytes, Head64(a, b, c, d));
    if asked.start < 0 {
        return asked.start;
    }
    files::open(me, asked, Wanted { flags, access: how & ACCESS, fd_flags: how >> FD_FLAGS_SHIFT, mode })
}
const ACCESS: i32 = 3;
const FOLLOW: i32 = 4;
const FD_FLAGS_SHIFT: i32 = 8;

#[unsafe(no_mangle)]
pub extern "C" fn close(caller: u32, fd: i32) -> i32 {
    files::close(Caller::of(caller), fd)
}
#[unsafe(no_mangle)]
pub extern "C" fn dup(caller: u32, fd: i32, target: i32, exact: i32, cloexec: i32) -> i32 {
    files::dup(Caller::of(caller), fd, target, exact != 0, cloexec != 0)
}

/// The mask as it was in the low half, and 0 or `NOT_HERE` in the high one. A signal that this would uncover is not for here,
/// because its handler has to run before the call returns.
#[unsafe(no_mangle)]
pub extern "C" fn mask(caller: u32, change: i32, bits: i32) -> i64 {
    let me = Caller::of(caller);
    let at = me.thread + proc::BLOCKED;
    let old = get(at);
    let next = match change {
        how::BLOCK => old | bits,
        how::UNBLOCK => old & !bits,
        how::SET => bits,
        _ => old,
    } & !UNCATCHABLE;
    if uncovers(me, next) {
        return NOT_HERE_WIDE;
    }
    if next == old {
        return old as u32 as i64;
    }
    // Only this Worker changes the mask of this thread, so it needs no lock. Whoever sends a signal has the lock from its look at
    // the mask until it has written down what follows: in `PENDING` or `KILL`, or in `SHARED` or `STOPPED` of the process. This
    // stores the mask first and looks then, so one of the two sees the other.
    crate::table::store(at, next);
    let lets_in = old & !next != 0;
    let holds_back = next & !old != 0;
    if lets_in && uncovers(me, next) || holds_back && is_sending(me) {
        crate::table::store(at, old);
        return NOT_HERE_WIDE;
    }
    old as u32 as i64
}
const NOT_HERE_WIDE: i64 = (NOT_HERE as i64) << 32;
/// Whether something is there that this mask does not hold back, for the thread or for its process.
#[inline(always)]
pub fn uncovers(me: Caller, mask: i32) -> bool {
    has_to_stop(me) || (load(me.thread + proc::PENDING) | load(me.process + proc::SHARED)) & !mask != 0
}
#[inline(always)]
fn has_to_stop(me: Caller) -> bool {
    load(me.thread + proc::KILL) != 0 || load(me.process + proc::STOPPED) != 0
}
/// Whether somebody may have looked at the mask before it changed, and end or stop the process for it. The lock comes first:
/// who has given it back has written `KILL` or `STOPPED` before.
#[inline(always)]
fn is_sending(me: Caller) -> bool {
    load(head(head::LOCK)) != 0 || has_to_stop(me)
}
