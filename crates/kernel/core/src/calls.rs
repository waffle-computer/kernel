//! What the part beside each program calls. `caller` is the row of a thread, and its Worker's number above that. Each call
//! answers as [`Answer`] says.
use crate::files::{self, Wanted};
use crate::path::{NOT_HERE, SLASH, Who};
use crate::stat::{Head64, Question, stat};
use abi::layout::{
    VERSION, caller, file, file_kind, handle, kernel, kernel_errno as errno, mask_change, proc,
    signal, store, store_errno,
};
use abi::{Answer, Reply};
use core::arch::wasm32::{u8x16_extract_lane, v128};
use ground::area::{Area, LONGEST_PATH};
use ground::lock;
use ground::rows::*;
use ground::table::*;

const AT_CWD: i32 = -2;
pub const FD_BYTES: u32 = 4;
const UNCATCHABLE: i32 = 1 << signal::KILL | 1 << signal::STOP;

/// Of all numbers that this module shares with TypeScript. A page refuses a module that says another one than its own.
#[unsafe(no_mangle)]
pub extern "C" fn version() -> i32 {
    VERSION
}

#[derive(Clone, Copy)]
pub struct Caller {
    pub slot: i32,
    /// The row of its process, which has the descriptors, the directory and the user.
    pub process: At,
    /// Its own row, with its signal mask. For the first thread of a process both are the same.
    pub thread: At,
    pub worker: u32,
}
impl Caller {
    #[inline(always)]
    pub fn of(caller: u32) -> Caller {
        let slot = (caller & caller::SLOT) as i32;
        let thread = process_row(slot);
        Caller {
            slot,
            process: process_row(get(thread + proc::HOME)),
            thread,
            worker: caller >> caller::SLOT_BITS,
        }
    }
    #[inline(always)]
    pub fn area(self) -> Area {
        Area::of(self.worker)
    }
    /// The descriptor's word, or 0.
    #[inline(always)]
    pub fn descriptor(self, fd: i32) -> i32 {
        if fd as u32 >= kernel::MAX_FDS as u32 {
            0
        } else {
            get(self.process + proc::FDS + fd as u32 * FD_BYTES)
        }
    }
    #[inline(always)]
    pub fn has_threads(self) -> bool {
        get(self.process + proc::THREADS) != 0
    }
    /// The inode of the directory where a relative path starts, or a negative answer.
    #[inline(always)]
    fn start(self, directory: i32) -> i32 {
        // Another thread may close it, so TypeScript holds it for the time of the call.
        if directory != AT_CWD && self.has_threads() {
            return NOT_HERE;
        }
        let number = if directory == AT_CWD {
            get(self.process + proc::CWD)
        } else {
            self.descriptor(directory) & kernel::FD_FILE
        };
        if number == 0 {
            return -errno::BADF;
        }
        let row = file_row(number - 1);
        if !is_stored(get(row + file::KIND)) {
            return -errno::NOTDIR;
        }
        let ino = get(handle_row(get(row + file::TARGET)) + handle::INODE);
        // In `/proc`.
        if ino >= store::COMPUTED {
            NOT_HERE
        } else {
            ino
        }
    }
}
#[inline(always)]
pub fn is_stored(kind: i32) -> bool {
    kind >= file_kind::REGULAR && kind < kernel::FIRST_ADDED_KIND
}

// The stage, see `ground::area`

/// 64 bytes of a program onto the stage: a piece of a path, or of what it writes.
#[unsafe(no_mangle)]
pub extern "C" fn put(caller: u32, offset: u32, a: v128, b: v128, c: v128, d: v128) {
    Area::of(caller >> caller::SLOT_BITS).put(offset, a, b, c, d);
}
#[unsafe(no_mangle)]
pub extern "C" fn put_long(caller: u32, offset: u32, value: u64) {
    Area::of(caller >> caller::SLOT_BITS).put_long(offset, value);
}
/// Where 64 bytes are that `take` in `lib.rs` loads.
#[unsafe(no_mangle)]
pub extern "C" fn staged(caller: u32, offset: u32) -> At {
    Area::of(caller >> caller::SLOT_BITS).staged(offset)
}
/// 8 bytes from the stage.
#[unsafe(no_mangle)]
pub extern "C" fn take_long(caller: u32, offset: u32) -> u64 {
    Area::of(caller >> caller::SLOT_BITS).long(offset)
}

// Paths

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
    Question {
        area: me.area(),
        who: Who::of(me.process),
        start,
        bytes,
        follow,
        path: path.cut(bytes),
    }
}

/// Where the fields are, or a negative answer.
#[unsafe(no_mangle)]
pub extern "C" fn stat_into(
    caller: u32,
    directory: i32,
    follow: i32,
    bytes: u32,
    a: v128,
    b: v128,
    c: v128,
    d: v128,
) -> i32 {
    let asked = question(
        Caller::of(caller),
        directory,
        follow != 0,
        bytes,
        Head64(a, b, c, d),
    );
    if asked.start < 0 {
        asked.start
    } else {
        stat(asked)
    }
}

/// `how` has the access in its lowest two bits, then whether to follow links, then from bit 8 on the flags of the descriptor.
#[unsafe(no_mangle)]
pub extern "C" fn open(
    caller: u32,
    directory: i32,
    flags: i32,
    how: i32,
    mode: i32,
    bytes: u32,
    a: v128,
    b: v128,
    c: v128,
    d: v128,
) -> Answer {
    let me = Caller::of(caller);
    let asked = question(me, directory, how & FOLLOW != 0, bytes, Head64(a, b, c, d));
    if asked.start < 0 {
        return Answer(asked.start);
    }
    Answer(files::open(
        me,
        asked,
        Wanted {
            flags,
            access: how & ACCESS,
            fd_flags: how >> FD_FLAGS_SHIFT,
            mode,
        },
    ))
}
const ACCESS: i32 = 3;
const FOLLOW: i32 = 4;
const FD_FLAGS_SHIFT: i32 = 8;

#[unsafe(no_mangle)]
pub extern "C" fn close(caller: u32, fd: i32) -> Answer {
    Answer(files::close(Caller::of(caller), fd))
}
#[unsafe(no_mangle)]
pub extern "C" fn dup(caller: u32, fd: i32, target: i32, exact: i32, cloexec: i32) -> Answer {
    Answer(files::dup(
        Caller::of(caller),
        fd,
        target,
        exact != 0,
        cloexec != 0,
    ))
}

// The signal mask

/// The mask as it was comes with the answer. A signal that this would uncover is not for here, because its handler has to run
/// before the call returns.
#[unsafe(no_mangle)]
pub extern "C" fn mask(caller: u32, change: i32, bits: i32) -> Reply {
    let me = Caller::of(caller);
    let at = me.thread + proc::BLOCKED;
    let old = get(at);
    let next = if change == mask_change::BLOCK {
        old | bits
    } else if change == mask_change::UNBLOCK {
        old & !bits
    } else if change == mask_change::SET {
        bits
    } else {
        old
    } & !UNCATCHABLE;
    if uncovers(me, next) {
        return Reply::only(Answer::NOT_HERE);
    }
    if next == old {
        return Reply::count(old as u32);
    }
    // Only this Worker changes the mask of this thread, so it needs no lock. Whoever sends a signal has the lock from its look at
    // the mask until it has written down what follows: in `PENDING` or `KILL`, or in `SHARED` or `STOPPED` of the process. This
    // stores the mask first and looks then, so one of the two sees the other.
    store(at, next);
    let lets_in = old & !next != 0;
    let holds_back = next & !old != 0;
    if lets_in && uncovers(me, next) || holds_back && is_sending(me) {
        store(at, old);
        return Reply::only(Answer::NOT_HERE);
    }
    Reply::count(old as u32)
}
/// Whether something is there that this mask does not hold back, for the thread or for its process.
#[inline(always)]
pub fn uncovers(me: Caller, mask: i32) -> bool {
    has_to_stop(me)
        || (load(me.thread + proc::PENDING) | load(me.process + proc::SHARED)) & !mask != 0
}
/// The same with the mask that it has: a handler comes before the call.
#[inline(always)]
pub fn is_called(me: Caller) -> bool {
    uncovers(me, get(me.thread + proc::BLOCKED))
}
#[inline(always)]
fn has_to_stop(me: Caller) -> bool {
    load(me.thread + proc::KILL) != 0 || load(me.process + proc::STOPPED) != 0
}
/// Whether somebody may have looked at the mask before it changed, and end or stop the process for it. The lock comes first:
/// who has given it back has written `KILL` or `STOPPED` before.
#[inline(always)]
fn is_sending(me: Caller) -> bool {
    lock::is_taken() || has_to_stop(me)
}
