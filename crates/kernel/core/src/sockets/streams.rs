//! The bytes of a connection. They go through its pipes, and this knows what else there is to say: an error of the connection, a
//! side that has shut down, and the time limits of a socket.
use crate::calls::Caller;
use crate::held::{Step, keep, opened};
use crate::pipes::{PIPE_BUF, ask_for_room, held, put_in, take_out};
use crate::waits::{give_up_after, wait_if_it_may, wake_waiters};
use abi::layout::{Domain, Errno, FileKind, SocketState, SocketType};
use abi::times::{Handled, Limit, Milliseconds};
use abi::{Refusal, Stop};
use ground::ids::FileId;
use ground::lock::{self, Locked, Outside};
use ground::packed::Packed;
use ground::tables::files::WaitList;
use ground::tables::sockets::{Shut, Socket};
use ground::word::Word;

/// Up to `bytes` onto the stage. What has come is there to be read, whatever happened afterwards.
///
/// A function of its own, as `write` is, so the reads of files stay small.
#[inline(never)]
pub fn read(
    outside: &mut Outside,
    caller: u32,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Packed<Result<u32, Stop>> {
    let me = Caller::of(caller);
    Packed::new(lock::with(outside, me.worker, |locked| {
        read_within(locked, me, fd, bytes, step)
    }))
}
#[inline(always)]
fn read_within(locked: Locked, me: Caller, fd: i32, bytes: u32, step: Step) -> Result<u32, Stop> {
    let file = opened(me, fd, step)?;
    let socket = stream(file)?;
    let pipe = socket.incoming().get();
    if let Some(pipe) = pipe {
        let there = held(pipe.row());
        if there > 0 {
            keep(locked, me, file, step);
            return Ok(take_out(locked, pipe, there, bytes));
        }
    }
    // The call ends with what it has, and the next one hears of an error.
    if step.is_later() {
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
    let row = pipe.ok_or(Errno::ENOTCONN)?.row();
    if row.writers().is(0) {
        return Ok(0);
    }
    let list = row.read_wait();
    Err(wait(locked, me, file, step, list, socket.receive_limit()))
}

/// The first `bytes` of the stage go to the other side, or as many as there is room for.
#[inline(never)]
pub fn write(
    outside: &mut Outside,
    caller: u32,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Packed<Result<u32, Stop>> {
    let me = Caller::of(caller);
    Packed::new(lock::with(outside, me.worker, |locked| {
        write_within(locked, me, fd, bytes, step)
    }))
}
#[inline(always)]
fn write_within(locked: Locked, me: Caller, fd: i32, bytes: u32, step: Step) -> Result<u32, Stop> {
    let file = opened(me, fd, step)?;
    let socket = stream(file)?;
    if socket.state().is(SocketState::Connecting) {
        let list = socket.wait();
        return Err(wait(locked, me, file, step, list, socket.send_limit()));
    }
    let is_unix = socket.domain().is(Domain::Unix);
    let to = socket.outgoing().get();
    let is_alone = to.is_some_and(|pipe| pipe.row().readers().is(0));
    if let Some(error) = socket.error().get()
        && !is_unix
    {
        // The first bytes of this call had nobody to read them, and the rest goes the same way.
        if step.is_later() && is_alone && error == Errno::EPIPE {
            return Ok(bytes);
        }
        return Err(told(locked, socket, error).into());
    }
    let Some(pipe) = to else {
        let was_never = is_unix && !socket.state().is(SocketState::Connected);
        let errno = if was_never {
            Errno::ENOTCONN
        } else {
            Errno::EPIPE
        };
        return Err(errno.into());
    };
    if socket.shut().get().has(Shut::WRITE) {
        return Err(Errno::EPIPE.into());
    }
    if is_alone {
        keep(locked, me, file, step);
        lose(locked, socket, bytes);
        return Ok(bytes);
    }
    if let Some(count) = put_in(locked, pipe, bytes, step.is_whole()) {
        keep(locked, me, file, step);
        return Ok(count);
    }
    let row = pipe.row();
    let list = row.write_wait();
    let stop = wait(locked, me, file, step, list, socket.send_limit());
    if !matches!(stop, Stop::Refused(_)) {
        ask_for_room(locked, row, bytes.min(PIPE_BUF));
    }
    Err(stop)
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

/// The socket behind an open file, if it has a connection or could get one.
#[inline(always)]
fn stream(file: FileId) -> Result<&'static Socket, Refusal> {
    let row = file.row();
    if !row.kind().is(FileKind::Socket) {
        return Err(Refusal::NotHere);
    }
    let socket = row.socket().get().row();
    if socket.kind().is(SocketType::Stream) {
        Ok(socket)
    } else {
        Err(Refusal::NotHere)
    }
}
/// An error of the connection is told once. That stays so, although the call fails with it.
#[inline(always)]
fn told(me: Locked, socket: &Socket, error: Errno) -> Errno {
    me.set(socket.error(), None);
    me.savepoint();
    error
}
/// The call goes on when somebody wakes this list, and gives up when the limit of the socket is over. As on Linux every handler
/// ends a call with a limit.
#[inline(always)]
fn wait(
    me: Locked,
    caller: Caller,
    file: FileId,
    step: Step,
    list: &WaitList,
    limit: &Word<u32>,
) -> Stop {
    if step.is_late() {
        return Errno::EAGAIN.into();
    }
    let limit = match limit.get() {
        0 => None,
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
