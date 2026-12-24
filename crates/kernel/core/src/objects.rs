//! `eventfd`, `timerfd_create`, `signalfd` and `epoll_create1`: a new object, and the descriptor that leads to it.
use crate::calls::{Caller, begin};
use crate::files::{bind, new_file};
use crate::{epoll, events, signal_files, timers};
use abi::layout::{Errno, FileKind, access, fd_flag, object_flag};
use abi::{Answer, Numbered, Refusal};
use ground::ids::{EpollId, EventId, Fd, SignalFileId, TimerId};
use ground::lock::{self, Locked};
use ground::tables::files::{File, FileFlags};

/// What the new open file leads to.
#[derive(Clone, Copy)]
enum Object {
    Event(EventId),
    Timer(TimerId),
    Signals(SignalFileId),
    Epoll(EpollId),
}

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
    let object = match kind {
        FileKind::Event => {
            knows(PLAIN | object_flag::SEMAPHORE)?;
            Object::Event(events::make(locked, about, flags)?)
        }
        FileKind::Timer => {
            let clock = timers::clock_of(about as i32)?;
            knows(PLAIN)?;
            Object::Timer(timers::make(locked, clock)?)
        }
        FileKind::Signal => {
            knows(PLAIN)?;
            Object::Signals(signal_files::make(locked, about)?)
        }
        FileKind::Epoll => {
            knows(object_flag::CLOEXEC)?;
            allowed = access::READ;
            Object::Epoll(epoll::make(locked)?)
        }
        _ => return Err(Refusal::NotHere),
    };
    let nonblocking = if flags & object_flag::NONBLOCK != 0 {
        fd_flag::NONBLOCK
    } else {
        0
    };
    let flags_of_file = FileFlags::new(nonblocking, allowed, false);
    let file = new_file(locked, me, kind, flags_of_file, |file| match object {
        Object::Event(event) => locked.fill(file.field(File::event), event),
        Object::Timer(timer) => locked.fill(file.field(File::timer), timer),
        Object::Signals(signals) => locked.fill(file.field(File::signals), signals),
        Object::Epoll(epoll) => locked.fill(file.field(File::epoll), epoll),
    })?;
    Ok(bind(locked, me, file, flags & object_flag::CLOEXEC != 0)?)
}
