//! Sockets between programs of this computer. A connected stream is two pipes, so its bytes go the way that those of a pipe go:
//! see `streams.rs`. Here is how sockets are made, and how they end.
mod circles;
mod connections;
mod datagrams;
mod names;
mod options;
mod page;
mod passing;
mod paths;
mod peers;
mod pending;
mod ready;
mod streams;

pub use passing::{lost_holder, unix_socket};
pub use ready::{lists_of, readiness};
pub use streams::{read, wait_for_room, way_out, write};

use crate::calls::{Caller, begin};
use crate::files::{bind, new_file, note_maker};
use crate::held::{Step, opened};
use crate::pipes::{self, End, Ends, close_end, held, new_pipe_within};
use crate::waits::{give_up_after, wait_if_it_may, wake_waiters};
use abi::layout::socket_flag;
use abi::layout::{
    Domain, Errno, FileKind, FileType, SocketState, SocketType, access, fd_flag, kernel,
};
use abi::times::{Handled, Limit, Milliseconds};
use abi::{Answer, Numbered, Refusal, Small, Stop};
use ground::free::Fresh;
use ground::ids::{Fd, FileId, PipeId, SocketId};
use ground::lock::{self, Locked};
use ground::packed::Packed;
use ground::tables::files::{File, FileFlags, WaitList, WaitSite};
use ground::tables::processes::Process;
use ground::tables::sockets::{Marks, Shut, Socket};
use ground::tables::store::Mode;
use ground::word::Word;

// Each queued child has two pipes, and the last end of one writes its state and two block fields.
// These ways to end a child write the most:
// - Its client has closed: two counts, both pipes (six), both socket states, the peer and its count,
//   and one link for the files that came with its bytes.
// - Its client is there: two counts, one pipe (three), the client's shutdown and error, the child's
//   state, the peer and its count, one link, and both ends of a queue that the child has to forget
//   because its row stays.
// - TCP has no files, and records a failed connect (three more words at most) in their place.
// Every block that becomes free can tell pipes that wait for one, see `tell_small_pipes` in pipes.rs. That writes one word for
// each, and only once. It needs no room of its own: every pipe has its share here, whether it is in the queue or not, and one that
// waits for a block has none, so its own end writes two words less.
// Whatever is written once has its own room: the listener, the tail of the dropped files and the
// call around it. The wait lists and watches are counted separately in waits.rs.
const WORDS_PER_PAIR: i32 = 13;
const AROUND_THE_QUEUE: i32 = 256;
pub const LISTENER_CHANGE: i32 = WORDS_PER_PAIR * (kernel::MOST_PIPES / 2) + AROUND_THE_QUEUE;

/// How many bytes a call has put onto the stage for the program.
#[derive(Clone, Copy)]
struct Length(u32);
impl Small for Length {
    #[inline(always)]
    fn small(self) -> u32 {
        self.0
    }
}

// What each call does first and last

/// The socket behind `fd`, or behind the open file that this thread has kept for its call.
#[inline(always)]
pub fn socket_of(me: Caller, fd: i32, step: Step) -> Result<(FileId, SocketId), Refusal> {
    if me.thread.uses().is(None) && me.descriptor(fd).is_none() {
        return Err(Errno::EBADF.into());
    }
    let file = opened(me, fd, step)?;
    let row = file.row();
    if row.kind().is(FileKind::Socket) {
        Ok((file, row.socket().get()))
    } else {
        Err(Errno::ENOTSOCK.into())
    }
}
const AT_ONCE: Step = Step(0);
/// Does `work` with the socket behind `fd`, for a call that never waits.
#[inline(always)]
fn with_socket<T>(
    caller: u32,
    fd: i32,
    work: impl FnOnce(Locked, Caller, SocketId) -> Result<T, Refusal>,
) -> Result<T, Refusal> {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        work(locked, me, behind(caller, fd).unpack()?)
    })
}
/// Not inlined, because many calls have it.
#[inline(never)]
fn behind(caller: u32, fd: i32) -> Packed<Result<SocketId, Refusal>> {
    Packed::new(socket_of(Caller::of(caller), fd, AT_ONCE).map(|(_, socket)| socket))
}
/// How many bytes wait there, for `FIONREAD`. Of datagrams only the first one counts, because one call brings no more.
#[inline(always)]
pub fn unread(socket: SocketId) -> Result<u32, Errno> {
    let row = socket.row();
    if row.state().is(SocketState::Listening) {
        return Err(Errno::EINVAL);
    }
    if row.kind().is(SocketType::Dgram) {
        return Ok(datagrams::length_of_first(row));
    }
    Ok(row.incoming().get().map_or(0, |pipe| held(pipe.row())))
}
/// An error of the connection is told once. That stays so, although the call fails with it.
#[inline(always)]
pub fn told(me: Locked, socket: &Socket, error: Errno) -> Errno {
    me.set(socket.error(), None);
    me.savepoint();
    error
}
/// With this limit a call does what it does with `O_NONBLOCK`. As on Linux it asks only once, so one that waits already goes on
/// when somebody changes the limit.
#[inline(always)]
fn never_waits(me: Caller, limit: &Word<u32>) -> bool {
    limit.get() == Socket::NEVER_WAITS && me.thread.wait_list().is(WaitSite::NONE)
}
/// The call goes on when somebody wakes this list, and gives up when the limit of the socket is over. As on Linux every handler
/// ends a call with a limit.
#[inline(always)]
pub fn wait(
    me: Locked,
    caller: Caller,
    file: FileId,
    step: Step,
    list: &WaitList,
    limit: &Word<u32>,
) -> Stop {
    wait_for(me, caller.number(), file, step, list, limit).unpack()
}
#[inline(never)]
fn wait_for(
    me: Locked,
    caller: u32,
    file: FileId,
    step: Step,
    list: &WaitList,
    limit: &Word<u32>,
) -> Packed<Stop> {
    Packed::new(wait_now(me, Caller::of(caller), file, step, list, limit))
}
#[inline(always)]
fn wait_now(
    me: Locked,
    caller: Caller,
    file: FileId,
    step: Step,
    list: &WaitList,
    limit: &Word<u32>,
) -> Stop {
    if step.is_late() || never_waits(caller, limit) {
        return Errno::EAGAIN.into();
    }
    let limit = match limit.get() {
        0 | Socket::NEVER_WAITS => None,
        time => Some(Limit {
            time: Milliseconds(time as f64),
            handled: Handled::Ends,
        }),
    };
    match wait_if_it_may(me, caller, file, list) {
        Ok(seen) => give_up_after(caller, seen, limit),
        Err(errno) => errno.into(),
    }
}
/// The number of a `SocketType`.
struct Kind(i32);
impl Small for Kind {
    #[inline(always)]
    fn small(self) -> u32 {
        self.0 as u32
    }
}
/// Whether what `fd` stands for is a socket, and of which type. Another thread can put something else there at once, so nobody has
/// more from the type than a hint which call to make.
#[unsafe(no_mangle)]
pub extern "C" fn socket_type(caller: u32, fd: i32) -> Answer {
    let kind_of = |socket: SocketId| Kind(socket.row().kind().raw().get());
    if let Ok((_, socket)) = socket_of(Caller::of(caller), fd, AT_ONCE) {
        return Ok::<_, Refusal>(kind_of(socket)).into();
    }
    // An error is what the program hears. Another thread may have closed the file while this looked at it, and put another socket
    // there, so it looks again when nobody can.
    with_socket(caller, fd, |_, _, socket| Ok(kind_of(socket))).into()
}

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

#[unsafe(no_mangle)]
pub extern "C" fn socket(caller: u32, domain: i32, ways: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let domain = Domain::from_number(domain).ok_or(Errno::EAFNOSUPPORT)?;
        let kind = SocketType::from_number(ways & socket_flag::BASE).ok_or(Errno::ENOTSUP)?;
        let new = create(locked, domain, kind).ok_or(Errno::ENFILE)?;
        give(locked, caller, new, Ways(ways))
            .unpack()
            .map_err(Refusal::from)
    })
    .into()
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
    join(me, one, other, Caller::of(caller).process).ok_or(Errno::ENFILE)?;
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
    // Linux sockfs starts with all permissions and zero times, also on an accepted socket.
    const EVERYONE: u32 = 0o777;
    me.fill(
        new.field(Socket::mode),
        Mode::new(FileType::Socket, EVERYONE),
    );
    me.fill(new.field(Socket::domain), domain);
    me.fill(new.field(Socket::kind), kind);
    me.fill(new.field(Socket::marks), Marks::heard_by(domain));
    me.set(new.id().row().state(), SocketState::New);
    if kind == SocketType::Dgram {
        let pipe = new_pipe_within(me)?;
        me.fill(new.field(Socket::incoming), Some(pipe));
    }
    Some(new.id())
}
/// Two pipes between two sockets of one process.
#[inline(always)]
fn join(me: Locked, one: SocketId, other: SocketId, maker: &Process) -> Option<()> {
    let there = new_pipe_within(me)?;
    let back = new_pipe_within(me)?;
    connect_to(me, one, other, back, there, Some(maker));
    connect_to(me, other, one, there, back, Some(maker));
    Some(())
}
/// One side of a connection, which learns which process made the other one, and in which of its programs.
#[inline(never)]
fn connect_to(
    me: Locked,
    one: SocketId,
    peer: SocketId,
    from: PipeId,
    to: PipeId,
    maker: Option<&Process>,
) {
    let row = one.row();
    peers::follow(me, row, peer);
    me.set(row.incoming(), Some(from));
    me.set(row.outgoing(), Some(to));
    if let Some(maker) = maker {
        peers::remember(me, row, maker);
    }
    me.set(row.state(), SocketState::Connected);
}
/// The first free descriptor of the caller gets the socket.
#[inline(never)]
fn give(me: Locked, caller: u32, socket: SocketId, ways: Ways) -> Packed<Result<Fd, Errno>> {
    let caller = Caller::of(caller);
    let open_on = |new: Fresh<_>| {
        me.fill(new.field(File::socket), socket);
        note_maker(me, caller, new);
    };
    let file = new_file(me, caller, FileKind::Socket, ways.flags(), open_on);
    Packed::new(file.and_then(|file| bind(me, caller, file, ways.closes_with_exec())))
}

// Ending them

/// One or both directions of a connection are over.
#[unsafe(no_mangle)]
pub extern "C" fn shutdown(caller: u32, fd: i32, how: i32) -> Answer {
    with_socket(caller, fd, |me, _, socket| {
        let how = Shut::from_program(how).ok_or(Errno::EINVAL)?;
        let row = socket.row();
        if let Some(listener) = row.pending_on().get() {
            pending::shutdown(me, row, listener);
            return Ok(());
        }
        if row.state().is(SocketState::Listening) {
            end_listening(me, row, how);
            return Ok(());
        }
        end_directions(me, row, how).map_err(Refusal::from)
    })
    .into()
}
/// A listener that is not to read any more. One of the internet is as before its `listen` then, without those who waited for it. A
/// local one keeps them, but nobody else gets in, also when it listens again.
#[inline(always)]
fn end_listening(me: Locked, row: &Socket, how: Shut) {
    if row.domain().is(Domain::Unix) {
        me.set(row.shut(), row.shut().get().and(how));
        wake_waiters(me, row.wait());
    } else if how.has(Shut::READ) {
        end_waiting(me, row);
        me.set(row.first(), None);
        me.set(row.last(), None);
        me.set(row.queued(), 0);
        me.set(row.state(), SocketState::New);
        tell_listeners(me, row);
        wake_waiters(me, row.wait());
    }
}
#[inline(always)]
fn end_directions(me: Locked, row: &Socket, how: Shut) -> Result<(), Errno> {
    if row.state().is(SocketState::Refused) {
        me.set(row.state(), SocketState::Dead);
        me.savepoint();
    }
    let has_peer = if row.kind().is(SocketType::Stream) {
        row.state().is(SocketState::Connected) && !is_over(row)
    } else {
        !row.peer_port().is(0)
    };
    // A new local one may say already that it won't send or receive.
    let may_be_early = row.domain().is(Domain::Unix) && row.state().is(SocketState::New);
    if !has_peer && !may_be_early {
        return Err(Errno::ENOTCONN);
    }
    me.set(row.shut(), row.shut().get().and(how));
    if how.has(Shut::WRITE) {
        finish_sending(me, row);
    }
    wake_all(me, row);
    // Whoever writes to a local socket that doesn't read any more hears of it at once.
    if how.has(Shut::READ)
        && row.domain().is(Domain::Unix)
        && let Some(peer) = peers::live(row)
    {
        end_writing(me, peer);
    }
    Ok(())
}

#[inline(always)]
fn finish_sending(me: Locked, row: &Socket) {
    if let Some(pipe) = row.outgoing().get() {
        me.set(row.outgoing(), None);
        close_end(me, pipe, End::Write);
        // Another thread may wait in `send` until there is room.
        wake_waiters(me, pipe.row().write_wait());
    }
}
/// A reset stops writes but leaves the outgoing pipe attached until close. Even after the pending
/// error has been consumed, shutdown sees the same end as it does after both FINs.
#[inline(always)]
fn is_over(row: &Socket) -> bool {
    !row.domain().is(Domain::Unix)
        && row.shut().get().has(Shut::WRITE)
        && row.incoming().get().is_none_or(pipes::is_over)
}
/// Nobody will read what this one sends. What it has sent stays there.
#[inline(always)]
fn end_writing(me: Locked, row: &Socket) {
    me.set(row.shut(), row.shut().get().and(Shut::WRITE));
    if let Some(pipe) = row.outgoing().get() {
        wake_waiters(me, pipe.row().write_wait());
    }
    wake_all(me, row);
}

// Closing them

/// Nobody has the socket open any more. The connections that wait to be accepted end with it.
pub fn close(me: Locked, socket: SocketId) {
    let row = socket.row();
    if let Some(listener) = row.pending_on().get() {
        pending::cancel(me, row, listener);
    }
    end_waiting(me, row);
    wake_waiters(me, row.wait());
    passing::discard(me, row);
    end(me, row, false);
}
/// Nobody will accept the connections that wait for this one.
#[inline(never)]
fn end_waiting(me: Locked, row: &Socket) {
    if row.pending_first().get().is_some() {
        pending::refuse(me, row);
    }
    let mut queues = passing::Queues::so_far();
    let mut waiting = row.first().get();
    for _ in 0..SocketId::MOST {
        let Some(connection) = waiting else {
            break;
        };
        let child = connection.row();
        waiting = child.next().get();
        // Its client may still have it as the peer, and then the row stays.
        queues.discard(me, child, !child.peers().is(0));
        end(me, child, true);
    }
    queues.finish(me);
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
    peers::retire(me, row);
}
/// What the other side of a connection sees when this one is closed. When that side changes itself, whoever polls it hears of
/// that too, because it may wait for nothing else, and the end of the bytes may have been told long ago.
#[inline(always)]
fn leave(me: Locked, row: &Socket, is_reset: bool) {
    let Some(other) = peers::leave(me, row) else {
        return;
    };
    if other.pending_on().get().is_some() {
        me.set(other.pending_on(), None);
        me.set(other.peer_port(), 0);
        return fail(me, other, Errno::ECONNREFUSED);
    }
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
        return wake_all(me, other);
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
    // A reset can overtake local TCP admission. The next connect must take
    // the error. A connection through a gateway keeps its remote host address.
    if other.marks().get().has(Marks::FRESH) && other.name_length().is(0) {
        return fail(me, other, error);
    }
    me.set(other.shut(), Shut::BOTH);
    me.set(other.error(), Some(error));
    wake_all(me, other);
}
/// The first connect to observe the new connection reports success.
#[inline(always)]
fn connected(me: Locked, row: &Socket) {
    me.set(row.state(), SocketState::Connected);
    me.set(row.marks(), row.marks().get().and(Marks::FRESH));
    wake_all(me, row);
}
/// A connection that was not there yet will never be.
#[inline(always)]
fn fail(me: Locked, row: &Socket, error: Errno) {
    me.set(row.state(), SocketState::Refused);
    me.set(row.shut(), Shut::BOTH);
    me.set(row.error(), Some(error));
    wake_all(me, row);
}
/// Its state, its error or what it has shut down is another one now.
#[inline(never)]
fn wake_all(me: Locked, row: &Socket) {
    wake_waiters(me, row.wait());
    // Whoever polls a socket with pipes is here, also to wait for room or only for errors.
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
