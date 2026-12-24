//! `eventfd`, `timerfd_create`, `signalfd`, `epoll_create1` and `inotify_init1`: a new object, and the descriptor that leads to it.
use crate::calls::{Caller, begin};
use crate::files::{bind, new_file};
use crate::{epoll, events, notices, signal_files, timers};
use abi::layout::{Errno, FileKind, access, fd_flag, object_flag};
use abi::{Answer, Numbered, Refusal};
use ground::ids::Fd;
use ground::lock::{self, Locked};
use ground::tables::files::{File, FileFlags};

/// The descriptor of a new object. What `about` says depends on the kind: the number that an `eventfd` begins with, the clock of
/// a timer, or the signals of a `signalfd`.
#[unsafe(no_mangle)]
pub extern "C" fn make(caller: u32, kind: i32, about: u32, flags: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        make_object(locked, me, FileKind::from_number(kind), about, flags)
    })
    .into()
}
/// When there is no room for one of its rows, the others are given back with the change.
#[inline(always)]
fn make_object(
    locked: Locked,
    me: Caller,
    kind: Option<FileKind>,
    about: u32,
    flags: i32,
) -> Result<Fd, Refusal> {
    const PLAIN: i32 = object_flag::CLOEXEC | object_flag::NONBLOCK;
    let kind = kind.ok_or(Refusal::NotHere)?;
    let knows = |known: i32| {
        if flags & !known == 0 {
            Ok(())
        } else {
            Err(Errno::EINVAL)
        }
    };
    let mut allowed = access::READ | access::WRITE;
    let target = match kind {
        FileKind::Event => {
            knows(PLAIN | object_flag::SEMAPHORE)?;
            events::make(locked, about, flags)?.index()
        }
        FileKind::Timer => {
            let clock = timers::clock_of(about as i32)?;
            knows(PLAIN)?;
            timers::make(locked, clock)?.index()
        }
        FileKind::Signal => {
            knows(PLAIN)?;
            signal_files::make(locked, about)?.index()
        }
        FileKind::Epoll => {
            knows(object_flag::CLOEXEC)?;
            allowed = access::READ;
            epoll::make(locked)?.index()
        }
        FileKind::Inotify => {
            knows(PLAIN)?;
            allowed = access::READ;
            notices::make(locked)?.index()
        }
        _ => return Err(Refusal::NotHere),
    };
    let nonblocking = if flags & object_flag::NONBLOCK != 0 {
        fd_flag::NONBLOCK
    } else {
        0
    };
    let flags_of_file = FileFlags::new(nonblocking, allowed, false);
    let file = new_file(locked, me, kind, flags_of_file, |file| {
        locked.fill(file.field(File::target), target);
    })?;
    Ok(bind(locked, me, file, flags & object_flag::CLOEXEC != 0)?)
}
