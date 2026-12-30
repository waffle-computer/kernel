//! `eventfd`, `timerfd_create`, `signalfd`, `epoll_create1`, `inotify_init1` and `pidfd_open`: a new object, and the descriptor that leads to it.
use crate::calls::{Caller, begin};
use crate::files::{bind, new_file};
use crate::{epoll, events, notices, process_files, signal_files, timers};
use abi::layout::{Clock, Errno, FileKind, access, fd_flag, object_flag};
use abi::{Answer, Numbered, Refusal};
use ground::ids::Fd;
use ground::lock::{self, Locked};
use ground::tables::files::{File, FileFlags};
use ground::tables::processes::Pid;

/// What the bridge can ask to create, with the argument that belongs to each kind.
enum Object {
    Event(u32),
    Timer(Clock),
    Signal(u32),
    Epoll,
    Inotify,
    Process(Pid),
}
impl Object {
    #[inline(always)]
    fn requested(kind: i32, about: u32, flags: i32) -> Result<Self, Errno> {
        const PLAIN: i32 = object_flag::CLOEXEC | object_flag::NONBLOCK;
        let (object, allowed) = match FileKind::from_number(kind).ok_or(Errno::EINVAL)? {
            FileKind::Event => (Self::Event(about), PLAIN | object_flag::SEMAPHORE),
            FileKind::Timer => (Self::Timer(timers::clock_of(about as i32)?), PLAIN),
            FileKind::Signal => (Self::Signal(about), PLAIN),
            FileKind::Epoll => (Self::Epoll, object_flag::CLOEXEC),
            FileKind::Inotify => (Self::Inotify, PLAIN),
            FileKind::Process => (Self::Process(Pid(about as i32)), object_flag::NONBLOCK),
            FileKind::Free
            | FileKind::PipeRead
            | FileKind::PipeWrite
            | FileKind::Terminal
            | FileKind::Regular
            | FileKind::Directory
            | FileKind::Device
            | FileKind::Image
            | FileKind::Computed
            | FileKind::Tty
            | FileKind::Master
            | FileKind::Socket
            | FileKind::Fifo
            | FileKind::Folder => return Err(Errno::EINVAL),
        };
        if flags & !allowed != 0 {
            return Err(Errno::EINVAL);
        }
        Ok(object)
    }
}

/// The descriptor of a new object. What `about` says depends on the kind: the number that an `eventfd` begins with, the clock of
/// a timer, the signals of a `signalfd`, or the number of a process.
#[unsafe(no_mangle)]
pub extern "C" fn make(caller: u32, kind: i32, about: u32, flags: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    let object = match Object::requested(kind, about, flags) {
        Ok(object) => object,
        Err(errno) => return Refusal::Errno(errno).into(),
    };
    lock::with(&mut outside, me.worker, |locked| {
        make_object(locked, me, object, flags)
    })
    .into()
}
/// When there is no room for one of its rows, the others are given back with the change.
#[inline(always)]
fn make_object(locked: Locked, me: Caller, object: Object, flags: i32) -> Result<Fd, Refusal> {
    let (kind, target) = match object {
        Object::Event(count) => (FileKind::Event, events::make(locked, count, flags)?.index()),
        Object::Timer(clock) => (FileKind::Timer, timers::make(locked, clock)?.index()),
        Object::Signal(mask) => (FileKind::Signal, signal_files::make(locked, mask)?.index()),
        Object::Epoll => (FileKind::Epoll, epoll::make(locked)?.index()),
        Object::Inotify => (FileKind::Inotify, notices::make(locked)?.index()),
        Object::Process(pid) => (FileKind::Process, process_files::make(locked, pid)?.index()),
    };
    let allowed = if kind == FileKind::Inotify {
        access::READ
    } else {
        access::READ | access::WRITE
    };
    let nonblocking = if flags & object_flag::NONBLOCK != 0 {
        fd_flag::NONBLOCK
    } else {
        0
    };
    let flags_of_file = FileFlags::new(nonblocking, allowed, false);
    let file = new_file(locked, me, kind, flags_of_file, |file| {
        locked.fill(file.field(File::target), target as i32);
        locked.fill(file.field(File::aux), 0);
    })?;
    // As on Linux, the program that an `exec` starts never gets what stands for a process.
    let closes = flags & object_flag::CLOEXEC != 0 || matches!(kind, FileKind::Process);
    Ok(bind(locked, me, file, closes)?)
}
