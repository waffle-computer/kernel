//! Sockets between programs of this computer. A connected stream is two pipes, so its bytes go the way that those of a pipe go:
//! see `streams.rs`. Here is how sockets are made, and how they end.
mod ready;
mod streams;

pub use ready::{lists_of, readiness};
pub use streams::{read, write};

use crate::calls::{Caller, begin};
use crate::files::{bind, new_file};
use crate::pipes::{End, Ends, close_end, held, new_pipe_within};
use crate::waits::wake_waiters;
use abi::layout::{Domain, Errno, FileKind, SocketState, SocketType, access, fd_flag, kernel};
use abi::layout::{socket_flag, store};
use abi::{Answer, Refusal};
use ground::free::Fresh;
use ground::ids::{Fd, PipeId, SocketId};
use ground::lock::{self, Locked};
use ground::packed::Packed;
use ground::tables::files::{File, FileFlags};
use ground::tables::processes::Pid;
use ground::tables::sockets::{Marks, Shut, Socket};

// The end of a listener ends all connections that wait for it, and each writes down up to so many words. Two pipes belong to one.
const WORDS_TO_END: i32 = 16;
const _: () = assert!(store::UNDO_PAIRS >= WORDS_TO_END * kernel::MOST_PIPES / 2);

// Making them

/// What the type of a new socket says beside the type itself, in the bits of `layout::socket_flag`.
#[derive(Clone, Copy)]
struct Ways(i32);
impl Ways {
    #[inline(always)]
    fn closes_with_exec(self) -> bool {
        self.0 & socket_flag::CLOEXEC != 0
    }
    #[inline(always)]
    fn flags(self) -> FileFlags {
        let nonblock = if self.0 & socket_flag::NONBLOCK != 0 {
            fd_flag::NONBLOCK
        } else {
            0
        };
        FileFlags::new(nonblock, access::READ | access::WRITE, false)
    }
}

/// Two Unix sockets that are connected.
#[unsafe(no_mangle)]
pub extern "C" fn socket_pair(caller: u32, ways: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        make_pair(locked, caller, Ways(ways)).map_err(Refusal::from)
    })
    .into()
}
#[inline(always)]
fn make_pair(me: Locked, caller: u32, ways: Ways) -> Result<Ends, Errno> {
    let one = create(me, Domain::Unix, SocketType::Stream).ok_or(Errno::ENFILE)?;
    let other = create(me, Domain::Unix, SocketType::Stream).ok_or(Errno::ENFILE)?;
    let pid = Caller::of(caller).process.pid().get();
    join(me, one, other, pid, pid).ok_or(Errno::ENFILE)?;
    Ok(Ends {
        reads: give(me, caller, one, ways).unpack()?,
        writes: give(me, caller, other, ways).unpack()?,
    })
}
/// A socket that nobody has yet. One for datagrams has a pipe of its own, where they arrive. Nothing when there is no room.
#[inline(never)]
fn create(me: Locked, domain: Domain, kind: SocketType) -> Option<SocketId> {
    let new = SocketId::first(SocketId::MOST).find_map(|socket| Fresh::of(me.quiet(), socket))?;
    new.clear(me.quiet());
    me.fill(new.field(Socket::domain), domain);
    me.fill(new.field(Socket::kind), kind);
    me.set(new.id().row().state(), SocketState::New);
    if kind == SocketType::Dgram {
        let pipe = new_pipe_within(me)?;
        me.fill(new.field(Socket::incoming), Some(pipe));
    }
    Some(new.id())
}
/// Two pipes between two sockets. Each side learns which process made the other.
#[inline(always)]
fn join(me: Locked, one: SocketId, other: SocketId, of_one: Pid, of_other: Pid) -> Option<()> {
    let there = new_pipe_within(me)?;
    let back = new_pipe_within(me)?;
    connect_to(me, one, other, back, there, of_other);
    connect_to(me, other, one, there, back, of_one);
    Some(())
}
#[inline(never)]
fn connect_to(me: Locked, one: SocketId, peer: SocketId, from: PipeId, to: PipeId, pid: Pid) {
    let row = one.row();
    me.set(row.peer(), Some(peer));
    me.set(row.incoming(), Some(from));
    me.set(row.outgoing(), Some(to));
    me.set(row.peer_pid(), pid);
    me.set(row.state(), SocketState::Connected);
}
/// The first free descriptor of the caller gets the socket.
#[inline(never)]
fn give(me: Locked, caller: u32, socket: SocketId, ways: Ways) -> Packed<Result<Fd, Errno>> {
    let caller = Caller::of(caller);
    let open_on = |new: Fresh<_>| me.fill(new.field(File::socket), socket);
    let file = new_file(me, caller, FileKind::Socket, ways.flags(), open_on);
    Packed::new(file.and_then(|file| bind(me, caller, file, ways.closes_with_exec())))
}

// Closing them

/// Nobody has the socket open any more. The connections that wait to be accepted end with it.
pub fn close(me: Locked, socket: SocketId) {
    let row = socket.row();
    let mut waiting = row.first().get();
    for _ in 0..SocketId::MOST {
        let Some(connection) = waiting else {
            break;
        };
        waiting = connection.row().next().get();
        end(me, connection.row(), true);
    }
    wake_waiters(me, row.wait());
    end(me, row, false);
}
#[inline(never)]
fn end(me: Locked, row: &Socket, is_reset: bool) {
    leave(me, row, is_reset);
    if let Some(pipe) = row.incoming().get() {
        close_end(me, pipe, End::Read);
        if row.kind().is(SocketType::Dgram) {
            close_end(me, pipe, End::Write);
        }
    }
    if let Some(pipe) = row.outgoing().get() {
        close_end(me, pipe, End::Write);
    }
    if row.state().is(SocketState::Listening) {
        tell_listeners(me, row);
    }
    me.set(row.state(), SocketState::Free);
}
/// What the other side of a connection sees when this one is closed.
#[inline(always)]
fn leave(me: Locked, row: &Socket, is_reset: bool) {
    let Some(peer) = row.peer().get() else {
        return;
    };
    let other = peer.row();
    me.set(other.peer(), None);
    if other.state().is(SocketState::Connecting) {
        return fail(me, other, Errno::ECONNRESET);
    }
    let has_unread = row
        .incoming()
        .get()
        .is_some_and(|pipe| held(pipe.row()) > 0);
    let is_lost = is_reset || has_unread || row.marks().get().has(Marks::RESET);
    if row.domain().is(Domain::Unix) {
        me.set(other.shut(), Shut::BOTH);
        if is_lost {
            me.set(other.error(), Some(Errno::ECONNRESET));
        }
        return;
    }
    // One that both sides have ended is over, and nothing can go wrong with it any more.
    let has_ended = row.shut().get().has(Shut::WRITE);
    if !is_lost || has_ended && other.shut().get().has(Shut::WRITE) {
        return;
    }
    let error = if has_ended {
        Errno::EPIPE
    } else {
        Errno::ECONNRESET
    };
    me.set(other.shut(), Shut::BOTH);
    me.set(other.error(), Some(error));
}
/// A connection that was not there yet will never be.
#[inline(always)]
fn fail(me: Locked, row: &Socket, error: Errno) {
    me.set(row.state(), SocketState::Refused);
    me.set(row.shut(), Shut::BOTH);
    me.set(row.error(), Some(error));
    wake_all(me, row);
}
#[inline(always)]
fn wake_all(me: Locked, row: &Socket) {
    wake_waiters(me, row.wait());
    // Whoever polls a socket with pipes is here, also to wait for room.
    if let Some(pipe) = row.incoming().get() {
        wake_waiters(me, pipe.row().read_wait());
    }
}
/// The page hears of every server that begins or ends to listen.
#[inline(always)]
fn tell_listeners(me: Locked, row: &Socket) {
    if !row.port().is(0) {
        me.wake_listeners();
    }
}
