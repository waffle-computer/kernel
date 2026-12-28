//! Whether an open file is ready. This is the only place where that is asked of all kinds of files, for `poll` as for `epoll`.
//!
//! A kind of file has two answers, each in a `match` here that names every kind: [`readiness`] says what it is ready for now, and
//! [`lists_of`] which lists somebody has to be on to hear when that may have changed. Whoever changes such a file calls
//! [`wake_waiters`](crate::waits::wake_waiters) for these lists. What the answers rest on is in the file of the feature.
//!
//! Rust knows every kind there is. For a file in a folder of the computer, [`Behind::Folder`], and for one that is closed,
//! [`Behind::Elsewhere`], TypeScript makes the whole call.
use crate::calls::{Behind, Caller};
use crate::pipes::{self, End};
use crate::waits::look_again_at;
use crate::{
    epoll, events, fifos, notices, process_files, signal_files, sockets, terminals, timers,
};
use abi::layout::Errno;
use abi::questions::{Ready, Want};
use abi::times::Moment;
use abi::{Refusal, Seen, Stop};
use ground::host;
use ground::ids::{FileId, Slot};
use ground::lock::{self, Ending, Locked, Outside};
use ground::packed::Packed;
use ground::tables::files::WaitList;

/// What the clock says, if the call has looked at it. Most files don't care what time it is, and asking JavaScript takes as long
/// as the rest of a short `poll`. So a call begins without it, and is made again when a file wants to know.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub struct Now(f64);
impl Now {
    const UNKNOWN: Now = Now(f64::NAN);
    #[inline(always)]
    pub fn moment(self) -> Result<Moment, Unsaid> {
        if self.0.is_nan() {
            Err(Unsaid::NeedsClock)
        } else {
            Ok(Moment(self.0))
        }
    }
}
/// Why a file has no answer.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Unsaid {
    /// It is of no kind that Rust knows, so TypeScript makes the call.
    Elsewhere,
    /// It has to know what time it is.
    NeedsClock,
}
/// How a call that asks files ends without its result.
#[derive(Clone, Copy)]
pub enum Halt {
    Stop(Stop),
    NeedsClock,
}
impl From<Unsaid> for Halt {
    #[inline(always)]
    fn from(unsaid: Unsaid) -> Halt {
        match unsaid {
            Unsaid::Elsewhere => Refusal::NotHere.into(),
            Unsaid::NeedsClock => Halt::NeedsClock,
        }
    }
}
impl From<Refusal> for Halt {
    #[inline(always)]
    fn from(refusal: Refusal) -> Halt {
        Halt::Stop(refusal.into())
    }
}
impl From<Errno> for Halt {
    #[inline(always)]
    fn from(errno: Errno) -> Halt {
        Halt::Stop(errno.into())
    }
}
impl From<Stop> for Halt {
    #[inline(always)]
    fn from(stop: Stop) -> Halt {
        Halt::Stop(stop)
    }
}
impl Ending for Halt {
    #[inline(always)]
    fn takes_back(self) -> bool {
        match self {
            Halt::Stop(stop) => stop.takes_back(),
            Halt::NeedsClock => true,
        }
    }
}

/// Does `ask` with the lock, and once more with the time when a file wants to know that.
#[inline(always)]
pub fn asking<T>(
    outside: &mut Outside,
    me: Caller,
    ask: impl Fn(Locked<'_>, Now) -> Result<T, Halt>,
) -> Result<T, Stop> {
    let mut now = Now::UNKNOWN;
    loop {
        let asked = lock::with(outside, me.worker, |locked| {
            me.area().look_at().put(NEVER);
            me.area().epolls_asked().put(0);
            ask(locked, now)
        });
        match asked {
            Ok(value) => return Ok(value),
            Err(Halt::Stop(stop)) => return Err(stop),
            Err(Halt::NeedsClock) => now = Now(host::moment(outside).0),
        }
    }
}
const NEVER: Moment = Moment(f64::INFINITY);
/// A file that was asked will be ready then without anybody waking whoever waits. Of several such moments the first counts.
#[inline(always)]
pub fn is_ready_at(locked: Locked, moment: Option<Moment>) {
    let soonest = locked.worker().area().look_at();
    if let Some(moment) = moment.filter(|&moment| moment < soonest.get()) {
        soonest.put(moment);
    }
}
/// The call waits on the lists of all files that it has asked, and looks again at the first moment that one of them has named.
#[inline(always)]
pub fn wait_for_any(me: Caller, seen: Seen) -> Stop {
    let soonest = me.area().look_at().get();
    look_again_at(me, seen, Some(soonest).filter(|&soonest| soonest < NEVER))
}

/// What an open file is ready for, of what somebody wants. Errors and the end of the other side are always told. `thread` is who
/// asks. A timer may be found due by this, and then whoever waits for it is woken.
#[inline(never)]
pub fn readiness(
    locked: Locked,
    thread: Slot,
    now: Now,
    file: FileId,
    want: Want,
) -> Packed<Result<Ready, Unsaid>> {
    Packed::new(readiness_of(locked, thread, now, file, want))
}
#[inline(always)]
fn readiness_of(
    locked: Locked,
    thread: Slot,
    now: Now,
    file: FileId,
    want: Want,
) -> Result<Ready, Unsaid> {
    let row = file.row();
    let reads = Ready::READ.only_if(want.reads());
    let writes = Ready::WRITE.only_if(want.writes());
    Ok(match Behind::of(row.kind().get()) {
        Behind::Store => reads.and(writes),
        Behind::Pipe(End::Read) => {
            let pipe = row.pipe().get();
            // A later timer can restart the pass. Undo restores the source but cannot recall its wake,
            // so get the clock before asking for deferred input.
            if want.reads() && !pipe.row().source().is(None) {
                now.moment()?;
            }
            let has_bytes = want.reads() && pipes::readable(locked, pipe) != 0;
            let is_over = Ready::HANGUP.only_if(pipes::is_over(pipe));
            reads.only_if(has_bytes).and(is_over)
        }
        Behind::Pipe(End::Write) => {
            let pipe = row.pipe().get();
            let is_broken = Ready::ERROR.only_if(pipes::is_broken(pipe));
            let has_room = want.writes() && pipes::has_room(locked, pipe);
            writes.only_if(has_room).and(is_broken)
        }
        Behind::Fifo => fifos::readiness(locked, row, want),
        Behind::Terminal => {
            let input = row.terminal().get().row().input_pipe().get();
            reads.only_if(pipes::has_bytes(input)).and(writes)
        }
        Behind::Tty => {
            let terminal = row.terminal().get().row();
            if terminals::is_hung_up(terminal) {
                reads.and(writes).and(Ready::HANGUP).and(Ready::ERROR)
            } else {
                let can_read = reads.only_if(terminals::can_read(terminal));
                can_read.and(writes.only_if(terminals::can_print(terminal)))
            }
        }
        Behind::Master => {
            let terminal = row.terminal().get().row();
            let can_read = reads.only_if(terminals::has_output(terminal));
            let can_write = writes.only_if(terminals::takes_keys(terminal));
            let is_over = Ready::HANGUP.only_if(terminals::is_left(terminal));
            can_read.and(can_write).and(is_over)
        }
        Behind::Event => {
            let event = row.event().get().row();
            let can_read = reads.only_if(events::can_read(event));
            can_read.and(writes.only_if(events::can_write(event)))
        }
        Behind::Timer => {
            let is_due = want.reads() && timers::is_due(locked, row.timer().get().row(), now)?;
            reads.only_if(is_due)
        }
        Behind::Signals => reads.only_if(signal_files::has_any(row.signals().get(), thread)),
        Behind::Epoll => {
            let epoll = row.epoll().get();
            reads.only_if(want.reads() && epoll::has_news(locked, thread, now, epoll)?)
        }
        Behind::Socket => sockets::readiness(locked, row.socket().get(), want),
        Behind::Watching => reads.only_if(notices::can_read(row.inotify().get())),
        Behind::Process => process_files::readiness(row.process().get(), reads),
        Behind::Folder | Behind::Elsewhere => return Err(Unsaid::Elsewhere),
    })
}

/// The lists of an open file.
pub type Lists = [Option<&'static WaitList>; 2];
/// Which lists are woken when what `readiness` says about these wants may have changed. A pipe is told that somebody waits for
/// room in it, which is a change of its own. What the caller knows is `known`: only something else is news.
#[inline(always)]
pub fn lists_of(locked: Locked, file: FileId, want: Want, known: Ready) -> Result<Lists, Unsaid> {
    let row = file.row();
    let only = |list: &'static WaitList| [Some(list), None];
    Ok(match Behind::of(row.kind().get()) {
        Behind::Store => [None, None],
        Behind::Pipe(End::Read) => only(row.pipe().get().row().read_wait()),
        Behind::Pipe(End::Write) => only(pipes::wait_for_room(locked, row.pipe().get())),
        Behind::Fifo => fifos::lists_of(locked, row),
        Behind::Terminal => {
            let input = row.terminal().get().row().input_pipe().get();
            only(input.row().read_wait())
        }
        Behind::Tty => {
            let terminal = row.terminal().get();
            let is_known = known.within(Ready::WRITE).is_any();
            let to_print = want
                .writes()
                .then(|| terminals::wait_to_print(locked, terminal, is_known));
            [Some(terminal.row().read_wait()), to_print]
        }
        Behind::Master => only(row.terminal().get().row().master_wait()),
        Behind::Event => {
            let event = row.event().get().row();
            [
                want.reads().then_some(event.read_wait()),
                want.writes().then_some(event.write_wait()),
            ]
        }
        Behind::Timer => only(row.timer().get().row().wait()),
        Behind::Signals => only(row.signals().get().row().wait()),
        Behind::Epoll => only(row.epoll().get().row().wait()),
        Behind::Socket => sockets::lists_of(locked, row.socket().get(), want),
        Behind::Watching => only(row.inotify().get().row().wait()),
        Behind::Process => only(row.process().get().row().wait()),
        Behind::Folder | Behind::Elsewhere => return Err(Unsaid::Elsewhere),
    })
}
