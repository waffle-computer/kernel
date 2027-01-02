//! The bytes of a connection. They go through its pipes, and this knows what else there is to say: an error of the connection, a
//! side that has shut down, and the time limits of a socket.
use crate::calls::{Caller, begin, changed};
use crate::held::{Step, hold, keep, opened};
use crate::pipes::{PIPE_BUF, ask_for_room, fits, held, parts, put_in, take_out};
use crate::sockets::{passing, peers, socket_of, told, wait};
use crate::waits::wake_waiters;
use abi::layout::{Domain, Errno, FileKind, SocketState, SocketType, moved, step};
use abi::{Refusal, Reply, Stop};
use ground::ids::{FileId, PipeId};
use ground::lock::{self, Locked, Outside};
use ground::packed::Packed;
use ground::tables::area::STAGE_BYTES;
use ground::tables::passing::PassedId;
use ground::tables::sockets::{Shut, Socket};
use ground::word::Word;

/// A lane can hand the call to another stack and a Worker can run another program between steps.
/// Keep the limit with the thread, under the same lock as the first bytes. The bridge starts the clock
/// only when it has to wait. Once it has waited it keeps that deadline across all further steps.
#[inline(always)]
fn keep_for_more(
    locked: Locked,
    me: Caller,
    file: FileId,
    step: Step,
    limit: &Word<u32>,
    may_wait: bool,
) {
    if !step.has_more() {
        return;
    }
    hold(locked, me, file);
    if may_wait && !step.is_later() {
        locked.set(me.thread.socket_limit(), limit.get());
    }
}

/// Only a continuation can read the saved word. The page writes in separate steps without MORE.
#[inline(always)]
fn stream_limit(me: Caller, step: Step, current: &Word<u32>) -> &Word<u32> {
    if step.is_later() && step.has_more() {
        return me.thread.socket_limit();
    }
    current
}

/// Up to `bytes` onto the stage. What has come is there to be read, whatever happened afterwards. A call that only looks begins
/// `from` bytes behind what it would read.
///
/// A function of its own, as `write` is, so the reads of files stay small.
#[inline(never)]
pub fn read(
    outside: &mut Outside,
    caller: u32,
    fd: i32,
    bytes: u32,
    step: Step,
    from: u32,
) -> Packed<Result<u32, Stop>> {
    let me = Caller::of(caller);
    Packed::new(lock::with_hot(outside, me.worker, |locked| {
        read_within(locked, me, fd, bytes, step, from)
    }))
}
#[inline(always)]
fn read_within(
    locked: Locked,
    me: Caller,
    fd: i32,
    bytes: u32,
    step: Step,
    from: u32,
) -> Result<u32, Stop> {
    let file = opened(me, fd, step)?;
    let socket = stream(locked, me, file)?;
    let pipe = socket.incoming().get();
    if let Some(pipe) = pipe {
        let there = held(pipe.row());
        if there > 0 {
            let count = match socket.first_passed().get() {
                Some(first) => {
                    let caller = me.number();
                    take_files(locked, caller, socket, pipe, first, (bytes, from), step)
                }
                None if step.is_peek() => look_at(locked, pipe, there, bytes, from),
                None => take_out(locked, me, pipe, there, bytes, step),
            };
            let more = step.wants_all() && (count & !moved::NEEDS_MORE) < bytes;
            keep_for_more(locked, me, file, step, socket.receive_limit(), more);
            return Ok(count);
        }
    }
    // The call ends with what it has, and the next one hears of an error.
    if step.is_later() && (!step.wants_all() || socket.error().get().is_some()) {
        return Ok(0);
    }
    // Whoever has seen the end of the stream already does not hear of a reset that came later.
    if let Some(error) = socket.error().get()
        && error != Errno::EPIPE
    {
        return Err(told(locked, socket, error).into());
    }
    if socket.shut().get().has(Shut::READ) {
        return Ok(0);
    }
    let Some(pipe) = pipe else {
        let is_unix = socket.domain().is(Domain::Unix);
        return Err(if is_unix {
            Errno::EINVAL
        } else {
            Errno::ENOTCONN
        }
        .into());
    };
    let row = pipe.row();
    if row.writers().is(0) {
        return Ok(0);
    }
    let list = row.read_wait();
    let limit = stream_limit(me, step, socket.receive_limit());
    Err(wait(locked, me, file, step, list, limit))
}

/// Bytes of a socket with files in its queue, `bytes` at most and `from` bytes on when it only looks. They end with those of the first
/// message that has files, and the files come with them. Nothing is lent here: the bytes leave the pipe in the change that hands over
/// the files.
#[inline(never)]
fn take_files(
    me: Locked,
    caller: u32,
    socket: &Socket,
    pipe: PipeId,
    first: PassedId,
    (bytes, from): (u32, u32),
    step: Step,
) -> u32 {
    let there = held(pipe.row());
    let tail = pipe.row().tail().get();
    if step.is_peek() {
        let count = look_at(me, pipe, there, bytes, from);
        // Nothing when somebody else has read since the step before.
        let wanted = if count < STAGE_BYTES {
            count
        } else {
            bytes.min(there - from)
        };
        let at = tail.wrapping_add(from);
        return passing::receive(me, caller, socket, first, at, wanted, step);
    }
    let came = passing::receive(me, caller, socket, first, tail, there.min(bytes), step);
    let bytes = came & !(moved::END_MESSAGE | moved::NEEDS_MORE);
    take_out(me, Caller::of(caller), pipe, there, bytes, step);
    came
}
/// As `take_out`, and all of it stays in the pipe. Of a call with several steps, a later one brings nothing when somebody else has
/// read meanwhile.
#[inline(always)]
fn look_at(me: Locked, pipe: PipeId, there: u32, bytes: u32, from: u32) -> u32 {
    let tail = pipe.row().tail().get();
    let area = me.worker().area();
    if from > 0 && area.position().get() != tail as f64 {
        return 0;
    }
    area.position().put(tail as f64);
    let count = there.saturating_sub(from).min(bytes).min(STAGE_BYTES);
    let (first, rest) = parts(pipe, tail.wrapping_add(from), count);
    area.stage().take(first);
    area.stage().part(first.len(), rest.len()).take(rest);
    count
}

/// `recv` and `send` are only for sockets, and another thread may have put a file at the descriptor since the caller looked. When one
/// comes after this, `read` and `write` begin the call anew.
#[inline(always)]
fn must_be_socket(outside: &mut Outside, me: Caller, fd: i32, step: Step) -> Result<(), Refusal> {
    if socket_of(me, fd, step).is_ok() {
        return Ok(());
    }
    look_with_lock(outside, me.number(), fd, step).unpack()
}
/// The program hears an error. Another thread may have closed the file during the first look, and put another socket there, so this
/// looks again when nobody can.
#[inline(never)]
fn look_with_lock(
    outside: &mut Outside,
    caller: u32,
    fd: i32,
    step: Step,
) -> Packed<Result<(), Refusal>> {
    let me = Caller::of(caller);
    Packed::new(lock::with(outside, me.worker, |_| {
        socket_of(me, fd, step).map(|_| ())
    }))
}
/// `read` for `recv`, which may leave everything where it is.
#[unsafe(no_mangle)]
pub extern "C" fn peek(caller: u32, fd: i32, bytes: u32, how: u32, from: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    if let Err(refusal) = must_be_socket(&mut outside, me, fd, Step(how)) {
        return Err::<u32, Refusal>(refusal).into();
    }
    read(&mut outside, caller, fd, bytes, Step(how), from)
        .unpack()
        .into()
}

/// What the stage has of the `bytes` that a call has left goes to the other side, or as much as there is room for. When nobody can
/// read it any more, all of them are lost at once.
#[inline(never)]
pub fn write(
    outside: &mut Outside,
    caller: u32,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Packed<Result<u32, Stop>> {
    let me = Caller::of(caller);
    Packed::new(lock::with_hot(outside, me.worker, |locked| {
        write_within(locked, me, fd, bytes, step)
    }))
}
/// `write` for `send`.
#[unsafe(no_mangle)]
pub extern "C" fn push(caller: u32, fd: i32, bytes: u32, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    if let Err(refusal) = must_be_socket(&mut outside, me, fd, Step(how)) {
        return Err::<u32, Refusal>(refusal).into();
    }
    write(&mut outside, caller, fd, bytes, Step(how))
        .unpack()
        .into()
}
#[inline(always)]
fn write_within(locked: Locked, me: Caller, fd: i32, bytes: u32, step: Step) -> Result<u32, Stop> {
    let file = opened(me, fd, step)?;
    let socket = stream(locked, me, file)?;
    if socket.state().is(SocketState::Connecting) {
        let list = socket.wait();
        return Err(wait(locked, me, file, step, list, socket.send_limit()));
    }
    let is_unix = socket.domain().is(Domain::Unix);
    let to = socket.outgoing().get();
    let is_alone = to.is_some_and(|pipe| pipe.row().readers().is(0));
    // A local socket says at once that it is broken. Only a call that has waited, or has sent a part, looks for an error first.
    if let Some(error) = socket.error().get()
        && (!is_unix || step.goes_on())
    {
        // The call ends with what went, and the next one hears of the error.
        if step.is_later() && !is_unix {
            return Err(broken(step).into());
        }
        return Err(told(locked, socket, error).into());
    }
    let Some(pipe) = to else {
        let was_never = is_unix && !socket.state().is(SocketState::Connected);
        let errno = if was_never {
            Errno::ENOTCONN
        } else {
            broken(step)
        };
        return Err(errno.into());
    };
    if socket.shut().get().has(Shut::WRITE) {
        return Err(broken(step).into());
    }
    if is_alone {
        keep(locked, me, file, step);
        lose(locked, socket, bytes);
        return Ok(bytes);
    }
    let staged = bytes.min(STAGE_BYTES);
    if let Some(peer) = shut_peer(socket) {
        // Even after shutdown, a full pipe cannot transmit the bytes that would draw a reset.
        let Some((count, _)) = fits(locked, pipe, staged, step.is_whole()) else {
            return Err(wait_for_room(locked, me, file, step, pipe, bytes));
        };
        keep(locked, me, file, step);
        if count > 0 {
            lose(locked, socket, count);
            locked.set(peer.error(), Some(Errno::ECONNRESET));
            super::finish_sending(locked, socket);
        }
        return Ok(count);
    }
    if let Some(count) = put_in(locked, pipe, staged, step.is_whole()) {
        let files = step.0 >> step::FILES_SHIFT;
        if files != 0 && count != 0 && is_unix {
            passing::attach(locked, me.number(), socket, pipe, count, files)?;
        }
        keep_for_more(locked, me, file, step, socket.send_limit(), count < bytes);
        return Ok(count);
    }
    Err(wait_for_room(locked, me, file, step, pipe, bytes))
}
/// Until there is room for `bytes`, or for the first of them.
#[inline(always)]
pub fn wait_for_room(
    locked: Locked,
    me: Caller,
    file: FileId,
    step: Step,
    pipe: PipeId,
    bytes: u32,
) -> Stop {
    let row = pipe.row();
    let limit = stream_limit(me, step, file.row().socket().get().row().send_limit());
    let stop = wait(locked, me, file, step, row.write_wait(), limit);
    if !matches!(stop, Stop::Refused(_)) {
        ask_for_room(locked, row, bytes.min(PIPE_BUF));
    }
    stop
}
/// The pipe that takes what goes out of a connection, if there is one and nothing else to say. Nobody has to ask for the kind or an
/// error here, because only a stream gets such a pipe, and whatever brings it an error ends both directions too.
#[inline(always)]
pub fn way_out(socket: &Socket) -> Option<PipeId> {
    // A loan must go back through the ordinary send if shutdown happened during the copy.
    let may_send = !socket.state().is(SocketState::Connecting)
        && !socket.shut().get().has(Shut::WRITE)
        && shut_peer(socket).is_none();
    socket.outgoing().get().filter(|_| may_send)
}
/// TCP only resets on new data after both directions have shut. SHUT_RD alone still accepts it.
#[inline(always)]
fn shut_peer(socket: &Socket) -> Option<&'static Socket> {
    let peer = peers::live(socket)?;
    (peer.shut().is(Shut::BOTH) && !socket.domain().is(Domain::Unix)).then_some(peer)
}
/// Why no more goes out. A call that has sent a part ends with that, so nobody is told the number of a later step. But `EPIPE` would
/// bring its signal all the same, and Linux sends one beside a part only for a pipe.
#[inline(always)]
fn broken(step: Step) -> Errno {
    if step.is_later() {
        Errno::ECONNRESET
    } else {
        Errno::EPIPE
    }
}
/// The other side is closed. As with TCP anywhere, the first bytes are lost, and only the answer to them says so.
#[inline(always)]
fn lose(me: Locked, socket: &Socket, bytes: u32) {
    if bytes == 0 {
        return;
    }
    me.set(socket.shut(), Shut::BOTH);
    me.set(socket.error(), Some(Errno::EPIPE));
    if let Some(pipe) = socket.incoming().get() {
        wake_waiters(me, pipe.row().read_wait());
    }
}

/// The socket behind an open file, if it has a connection or could get one. Whoever comes here has seen a socket at the descriptor.
#[inline(always)]
fn stream(locked: Locked, me: Caller, file: FileId) -> Result<&'static Socket, Refusal> {
    let row = file.row();
    if !row.kind().is(FileKind::Socket) {
        return Err(changed(locked.quiet(), row));
    }
    let socket = row.socket().get().row();
    if socket.kind().is(SocketType::Stream) {
        Ok(socket)
    } else {
        // A datagram moves as a whole, so its call begins anew. One that is over in one step still finds this socket then. A longer
        // one lets go of it before and looks at the descriptor again, as if it had begun after whatever another thread did there.
        hold(locked, me, file);
        locked.savepoint();
        Err(Errno::EPROTOTYPE.into())
    }
}
