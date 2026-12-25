//! The bytes of a connection. They go through its pipes, and this knows what else there is to say: an error of the connection, a
//! side that has shut down, and the time limits of a socket.
use crate::calls::{ANOTHER_BY_NOW, Caller, begin};
use crate::held::{Step, keep, opened};
use crate::pipes::{PIPE_BUF, ask_for_room, held, parts, put_in, take_out};
use crate::sockets::{told, wait};
use crate::waits::wake_waiters;
use abi::layout::{Domain, Errno, FileKind, SocketState, SocketType};
use abi::{Refusal, Reply, Stop};
use ground::ids::{FileId, PipeId};
use ground::lock::{self, Locked, Outside};
use ground::packed::Packed;
use ground::tables::area::STAGE_BYTES;
use ground::tables::sockets::{Shut, Socket};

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
    let socket = stream(file)?;
    let pipe = socket.incoming().get();
    if let Some(pipe) = pipe {
        let there = held(pipe.row());
        if step.is_peek() && there > 0 {
            keep(locked, me, file, step);
            return Ok(look_at(locked, pipe, there, bytes, from));
        }
        if there > 0 {
            keep(locked, me, file, step);
            return Ok(take_out(locked, pipe, there, bytes, step));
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
    Err(wait(locked, me, file, step, list, socket.receive_limit()))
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

/// The same for `recv`, which may leave everything where it is.
#[unsafe(no_mangle)]
pub extern "C" fn peek(caller: u32, fd: i32, bytes: u32, how: u32, from: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    match opened(me, fd, Step(how)) {
        Err(refusal) => return Err::<u32, Refusal>(refusal).into(),
        Ok(file) if !file.row().kind().is(FileKind::Socket) => {
            return Err::<u32, Refusal>(Errno::ENOTSOCK.into()).into();
        }
        Ok(_) => {}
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
    if is_alone && bytes > 0 {
        keep(locked, me, file, step);
        lose(locked, socket, bytes);
        return Ok(bytes);
    }
    if let Some(count) = put_in(locked, pipe, bytes.min(STAGE_BYTES), step.is_whole()) {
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
fn stream(file: FileId) -> Result<&'static Socket, Refusal> {
    let row = file.row();
    if !row.kind().is(FileKind::Socket) {
        return Err(ANOTHER_BY_NOW);
    }
    let socket = row.socket().get().row();
    if socket.kind().is(SocketType::Stream) {
        Ok(socket)
    } else {
        Err(Refusal::NotHere)
    }
}
