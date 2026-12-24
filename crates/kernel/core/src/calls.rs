//! What the part beside each program calls. Numbers become types here, and nowhere behind this: `caller` is the row of a thread,
//! and its Worker's number above that. Each call answers as [`Answer`] says.
use crate::files::{self, Wanted};
use crate::path::{SLASH, Who, charge_links};
use crate::pipes::End;
use crate::stat::{Head64, Question, stat};
use abi::layout::{Errno, FileKind, MaskChange, VERSION, caller};
use abi::{Answer, Numbered, Refusal, Reply, Small};
use core::arch::wasm32::{u8x16_extract_lane, v128};
use ground::Cut;
use ground::ids::{Fd, FileId, InodeId, Slot, WorkerId};
use ground::lock::{self, Outside};
use ground::tables::area::{Area, LONGEST_PATH, Loaded};
use ground::tables::files::{Descriptor, File};
use ground::tables::processes::{Process, Signal, SignalSet};
use ground::word::{OrZero, Word};

pub const AT_CWD: i32 = -2;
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
    /// The file at `fd`, for a call that does something with it. What `O_PATH` opened is only a name.
    #[inline(always)]
    pub fn file(self, fd: i32) -> Result<&'static File, Errno> {
        let file = self.descriptor(fd).ok_or(Errno::EBADF)?.file().row();
        if file.flags().get().is_path_only() {
            return Err(Errno::EBADF);
        }
        Ok(file)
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
    /// The directory where a relative path starts. Another thread may go to another one meanwhile, or put another file at the
    /// descriptor. Then somebody else gets the rows that this reads, so it reads them again.
    #[inline(always)]
    fn start(self, directory: i32) -> Result<InodeId, Refusal> {
        loop {
            let file = self.directory(directory);
            let found = file.ok_or(Errno::EBADF.into()).and_then(inode_of);
            if !self.has_threads() {
                return found;
            }
            self.area().fence().settle_loads();
            if self.directory(directory) == file {
                return found;
            }
        }
    }
    #[inline(always)]
    fn directory(self, directory: i32) -> Option<FileId> {
        if directory == AT_CWD {
            return self.process.cwd().load();
        }
        let fd = Fd::from_program(directory)?;
        self.place(fd).load().map(Descriptor::file)
    }
}
/// The directory of the store that is open there.
#[inline(always)]
fn inode_of(file: FileId) -> Result<InodeId, Refusal> {
    let open = file.row();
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
#[inline(always)]
fn worker_of(caller: u32) -> WorkerId {
    WorkerId::at(caller >> caller::SLOT_BITS)
}
/// What is behind an open file, and so what its end does.
pub enum Behind {
    /// A handle of the store.
    Store,
    /// One end of a pipe.
    Pipe(End),
    /// A terminal, which stays when nobody has it open.
    Terminal,
    /// The end of one of these is still for TypeScript. So is a word that says nothing we know.
    Elsewhere,
}
impl Behind {
    /// This names every kind there is. Whoever adds one gives it a name of its own in `Behind`, and then the compiler shows each
    /// place that has to know what it does.
    #[inline(always)]
    pub fn of(kind: Option<FileKind>) -> Behind {
        let Some(kind) = kind else {
            return Behind::Elsewhere;
        };
        match kind {
            FileKind::Regular
            | FileKind::Directory
            | FileKind::Device
            | FileKind::Image
            | FileKind::Computed => Behind::Store,
            FileKind::PipeRead => Behind::Pipe(End::Read),
            FileKind::PipeWrite => Behind::Pipe(End::Write),
            FileKind::Terminal => Behind::Terminal,
            FileKind::Free
            | FileKind::Tty
            | FileKind::Master
            | FileKind::Socket
            | FileKind::Event
            | FileKind::Timer
            | FileKind::Signal
            | FileKind::Epoll
            | FileKind::Fifo
            | FileKind::Inotify => Behind::Elsewhere,
        }
    }
}
/// Whether an open file of this kind has a handle of the store behind it.
#[inline(always)]
pub fn is_stored(kind: Option<FileKind>) -> bool {
    matches!(Behind::of(kind), Behind::Store)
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

/// A path as a program gives it.
#[derive(Clone, Copy)]
pub struct Given {
    /// Where it starts when it is relative: a descriptor or `AT_CWD`.
    pub directory: i32,
    pub follow: bool,
    pub bytes: u32,
    pub path: Head64,
}
impl Given {
    #[inline(always)]
    pub fn new(directory: i32, follow: bool, bytes: u32, path: Head64) -> Given {
        Given {
            directory,
            follow,
            bytes,
            path,
        }
    }
    /// What it asks now. Under the lock it stays so.
    #[inline(always)]
    pub fn by(self, me: Caller) -> Result<Question, Refusal> {
        if self.bytes == 0 {
            return Err(Errno::ENOENT.into());
        }
        if self.bytes > LONGEST_PATH {
            return Err(Errno::ENAMETOOLONG.into());
        }
        Ok(Question {
            area: me.area(),
            who: Who::of(me.process),
            start: self.start(me)?,
            bytes: self.bytes,
            follow: self.follow,
            path: self.path.cut(self.bytes),
        })
    }
    /// Whether it still starts there, so that nobody else has got that directory's row since.
    #[inline(always)]
    pub fn starts_at(self, me: Caller, start: InodeId) -> bool {
        !me.has_threads() || self.start(me) == Ok(start)
    }
    #[inline(always)]
    fn start(self, me: Caller) -> Result<InodeId, Refusal> {
        if u8x16_extract_lane::<0>(self.path.0) == SLASH {
            Ok(InodeId::ROOT)
        } else {
            me.start(self.directory)
        }
    }
}

/// A whole call that finds files by their paths. What links on the way have said counts at its end.
#[inline(always)]
pub fn with_paths<T: Small>(
    caller: u32,
    make: impl FnOnce(&mut Outside, Caller) -> Result<T, Refusal>,
) -> Answer {
    let (me, mut outside) = begin(caller);
    let made = make(&mut outside, me);
    charge_links(&outside, me.area());
    made.into()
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
    let (me, mut outside) = begin(caller);
    let given = Given {
        directory,
        follow: follow != 0,
        bytes,
        path: Head64(a, b, c, d),
    };
    stat(&mut outside, me, given).into()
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
    let given = Given {
        directory,
        follow: how & FOLLOW != 0,
        bytes,
        path: Head64(a, b, c, d),
    };
    files::open(&mut outside, me, given, wanted).into()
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

// Signals, and the mask of a thread

/// Whether the program has to do something before its call returns: run a signal handler, stop or leave. The part beside it asks
/// that at the end of every call, so no call here has to think of it.
///
/// So the first look has only plain loads. With atomic ones every short call took about a tenth longer in JavaScriptCore on x86. A
/// signal that comes in the same moment is found at the end of the next call, as if it had come a little later. A call that waits
/// looks again itself.
#[unsafe(no_mangle)]
pub extern "C" fn is_called(caller: u32) -> bool {
    let Caller {
        thread, process, ..
    } = Caller::of(caller);
    let waiting = thread.pending().get().and(process.shared().get());
    let has_signal = !waiting.without(thread.blocked().get()).is_empty();
    let seems_due =
        has_signal || thread.kill().get().is_some() || process.stopped().get().is_some();
    seems_due && is_due(thread)
}

/// The mask as it was comes with the answer. A signal that this would uncover is not for here, because what it does
/// without a handler is still in TypeScript.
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
