//! What the part beside each program calls. Numbers become types here, and nowhere behind this: `caller` is the row of a thread,
//! and its Worker's number above that. Each call answers as [`Answer`] says.
use crate::files::{self, Wanted};
use crate::path::{SLASH, Who};
use crate::stat::{Head64, Question, stat};
use abi::layout::{Errno, FileKind, MaskChange, VERSION, caller};
use abi::{Answer, Numbered, Refusal, Reply, Stop};
use core::arch::wasm32::{u8x16_extract_lane, v128};
use ground::Cut;
use ground::ids::{Fd, InodeId, Slot, WorkerId};
use ground::lock::{self, Outside};
use ground::tables::area::{Area, LONGEST_PATH, Loaded};
use ground::tables::files::Descriptor;
use ground::tables::processes::{Process, Signal, SignalSet};
use ground::word::{OrZero, Word};

const AT_CWD: i32 = -2;
const UNCATCHABLE: SignalSet = SignalSet::all_of(&[Signal::KILL, Signal::STOP]);

/// Of all numbers that this module shares with TypeScript. A page refuses a module that says another one than its own.
#[unsafe(no_mangle)]
pub extern "C" fn version() -> i32 {
    VERSION
}

/// The start of a call that takes the lock.
#[inline(always)]
#[expect(clippy::disallowed_methods, reason = "this is the start of the call")]
pub fn begin(caller: u32) -> (Caller, Outside) {
    (Caller::of(caller), Outside::at_the_start())
}

/// Who makes a call.
#[derive(Clone, Copy)]
pub struct Caller {
    pub slot: Slot,
    /// The row of its process, which has the descriptors, the directory and the user.
    pub process: &'static Process,
    /// Its own row, with its signal mask. For the first thread of a process both are the same.
    pub thread: &'static Process,
    pub worker: WorkerId,
}
impl Caller {
    #[inline(always)]
    pub fn of(caller: u32) -> Caller {
        let slot = Slot::at(caller & caller::SLOT);
        let thread = slot.row();
        Caller {
            slot,
            process: thread.home().get().row(),
            thread,
            worker: worker_of(caller),
        }
    }
    #[inline(always)]
    pub fn area(self) -> &'static Area {
        self.worker.area()
    }
    /// The word of a descriptor.
    #[inline(always)]
    pub fn place(self, fd: Fd) -> &'static Word<OrZero<Descriptor>> {
        self.process.fds().at(fd.index())
    }
    /// What the program calls `fd`, if that is open.
    #[inline(always)]
    pub fn descriptor(self, fd: i32) -> Option<Descriptor> {
        Fd::from_program(fd).and_then(|fd| self.place(fd).get())
    }
    #[inline(always)]
    pub fn has_threads(self) -> bool {
        !self.process.threads().is(0)
    }
    /// It is the only thread of its process.
    #[inline(always)]
    pub fn is_alone(self) -> bool {
        !self.has_threads() && self.thread.home().is(self.slot)
    }
    /// What a call that can wait answers. It ends every such call, because a program runs a signal handler that is due before
    /// such a call returns.
    #[inline(always)]
    pub fn reply(self, result: Result<u32, Stop>) -> Reply {
        let is_over = matches!(result, Ok(_) | Err(Stop::Refused(_)));
        Reply::of(result, is_over && self.is_called())
    }
    /// Whether the program has to do something before its call returns: run a handler, stop or leave.
    #[inline(always)]
    fn is_called(self) -> bool {
        uncovers(self, self.thread.blocked().get()) && is_due(self.thread)
    }
    /// The directory where a relative path starts.
    #[inline(always)]
    fn start(self, directory: i32) -> Result<InodeId, Refusal> {
        // Another thread may close it, so TypeScript holds it for the time of the call.
        if directory != AT_CWD && self.has_threads() {
            return Err(Refusal::NotHere);
        }
        let file = if directory == AT_CWD {
            self.process.cwd().get()
        } else {
            self.descriptor(directory).map(Descriptor::file)
        };
        let open = file.ok_or(Errno::EBADF)?.row();
        if !is_stored(open.kind().get()) {
            return Err(Errno::ENOTDIR.into());
        }
        let handle = open.handle().get().ok_or(Refusal::NotHere)?;
        match handle.row().inode().get() {
            Some(inode) if !inode.is_computed() => Ok(inode),
            // In `/proc`.
            _ => Err(Refusal::NotHere),
        }
    }
}
#[inline(always)]
fn worker_of(caller: u32) -> WorkerId {
    WorkerId::at(caller >> caller::SLOT_BITS)
}
/// Whether an open file of this kind has a handle of the store behind it.
#[inline(always)]
pub fn is_stored(kind: Option<FileKind>) -> bool {
    match kind {
        Some(
            FileKind::Regular
            | FileKind::Directory
            | FileKind::Device
            | FileKind::Image
            | FileKind::Computed,
        ) => true,
        Some(
            FileKind::Free
            | FileKind::PipeRead
            | FileKind::PipeWrite
            | FileKind::Terminal
            | FileKind::Timer,
        )
        | None => false,
    }
}

// The stage, see `ground::tables::area`

/// 64 bytes of a program onto the stage: a piece of a path, or of what it writes.
#[unsafe(no_mangle)]
pub extern "C" fn put(caller: u32, offset: u32, a: v128, b: v128, c: v128, d: v128) {
    Head64(a, b, c, d).put(worker_of(caller).area().staged(offset));
}
#[unsafe(no_mangle)]
pub extern "C" fn put_long(caller: u32, offset: u32, value: u64) {
    worker_of(caller).area().staged(offset).put_long(0, value);
}
/// Where 64 bytes are that `take` in `lib.rs` loads.
#[unsafe(no_mangle)]
pub extern "C" fn staged(caller: u32, offset: u32) -> Loaded {
    worker_of(caller).area().staged(offset).into()
}
/// 8 bytes from the stage.
#[unsafe(no_mangle)]
pub extern "C" fn take_long(caller: u32, offset: u32) -> u64 {
    worker_of(caller).area().staged(offset).long(0)
}

// Paths

/// What was asked about a path.
#[inline(always)]
fn question(
    me: Caller,
    directory: i32,
    follow: bool,
    bytes: u32,
    path: Head64,
) -> Result<Question, Refusal> {
    if bytes == 0 {
        return Err(Errno::ENOENT.into());
    }
    if bytes > LONGEST_PATH {
        return Err(Errno::ENAMETOOLONG.into());
    }
    let start = if u8x16_extract_lane::<0>(path.0) == SLASH {
        InodeId::ROOT
    } else {
        me.start(directory)?
    };
    Ok(Question {
        area: me.area(),
        who: Who::of(me.process),
        start,
        bytes,
        follow,
        path: path.cut(bytes),
    })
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
) -> Loaded {
    let path = Head64(a, b, c, d);
    question(Caller::of(caller), directory, follow != 0, bytes, path)
        .and_then(stat)
        .into()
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
    const ACCESS: i32 = 3;
    const FOLLOW: i32 = 4;
    const FD_FLAGS_SHIFT: i32 = 8;
    let (me, mut outside) = begin(caller);
    let wanted = Wanted {
        flags,
        access: how & ACCESS,
        fd_flags: how >> FD_FLAGS_SHIFT,
        mode: mode as u32,
    };
    let path = Head64(a, b, c, d);
    question(me, directory, how & FOLLOW != 0, bytes, path)
        .and_then(|asked| files::open(&mut outside, me, asked, wanted))
        .into()
}

#[unsafe(no_mangle)]
pub extern "C" fn close(caller: u32, fd: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    files::close(&mut outside, me, fd).into()
}
#[unsafe(no_mangle)]
pub extern "C" fn dup(caller: u32, fd: i32, target: i32, exact: i32, cloexec: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    files::dup(&mut outside, me, fd, target, exact != 0, cloexec != 0).into()
}

// The signal mask

/// The mask as it was comes with the answer. A signal that this would uncover is not for here, because its handler has to run
/// before the call returns.
#[unsafe(no_mangle)]
pub extern "C" fn mask(caller: u32, change: i32, bits: u32) -> Reply {
    let change = MaskChange::from_number(change);
    change_mask(Caller::of(caller), change, SignalSet::from_bits(bits))
        .map(SignalSet::bits)
        .into()
}
/// Without a change it only tells the mask.
#[inline(always)]
fn change_mask(
    me: Caller,
    change: Option<MaskChange>,
    signals: SignalSet,
) -> Result<SignalSet, Refusal> {
    let mask = me.thread.blocked();
    let old = mask.get();
    let next = match change {
        Some(MaskChange::Block) => old.and(signals),
        Some(MaskChange::Unblock) => old.without(signals),
        Some(MaskChange::Set) => signals,
        None => old,
    }
    .without(UNCATCHABLE);
    if uncovers(me, next) {
        return Err(Refusal::NotHere);
    }
    if next == old {
        return Ok(old);
    }
    // Only this Worker changes the mask of this thread, so it needs no lock. Whoever sends a signal has the lock from its look at
    // the mask until it has written down what follows: in `pending` or `kill`, or in `shared` or `stopped` of the process. This
    // stores the mask first and looks then, so one of the two sees the other.
    mask.without_lock().store(next);
    let lets_in = !old.without(next).is_empty();
    let holds_back = !next.without(old).is_empty();
    if lets_in && uncovers(me, next) || holds_back && is_sending(me) {
        mask.without_lock().store(old);
        return Err(Refusal::NotHere);
    }
    Ok(old)
}
/// Whether something is there that this mask does not hold back, for the thread or for its process.
#[inline(always)]
fn uncovers(me: Caller, mask: SignalSet) -> bool {
    let waiting = me.thread.pending().load().and(me.process.shared().load());
    has_to_stop(me) || !waiting.without(mask).is_empty()
}
/// The same for the mask that it has, looked at closely. A signal can also wait because the program is in the middle of something.
/// It gets one row and not the whole `Caller`, which would need a stack here.
#[inline(never)]
fn is_due(thread: &'static Process) -> bool {
    let process = thread.home().get().row();
    let waiting = thread.pending().load().and(process.shared().load());
    let caught = waiting.within(process.caught().get());
    let has_handler = !caught.without(thread.blocked().get()).is_empty();
    must_stop(thread, process) || has_handler && thread.critical().is(0)
}
#[inline(always)]
fn has_to_stop(me: Caller) -> bool {
    must_stop(me.thread, me.process)
}
#[inline(always)]
fn must_stop(thread: &Process, process: &Process) -> bool {
    thread.kill().load().is_some() || process.stopped().load().is_some()
}
/// Whether somebody may have looked at the mask before it changed, and end or stop the process for it. The lock comes first:
/// who has given it back has written `kill` or `stopped` before.
#[inline(always)]
fn is_sending(me: Caller) -> bool {
    lock::is_taken() || has_to_stop(me)
}
