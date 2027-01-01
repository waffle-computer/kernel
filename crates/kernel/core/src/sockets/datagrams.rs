//! Datagrams on this computer. A socket for them has a pipe of its own, and each one stands there with a head that says how long
//! it is and where it came from. One that finds no room is lost, as on every network.
//!
//! One that is larger than the stage crosses in several steps. On its way out it is put together in a pipe that only this call
//! has, so whoever reads sees all of it or nothing. On its way in it stays where it is until the last step has brought the rest.
use super::names::{Address, Form, Purpose, at_port, have_port};
use super::{socket_of, told, wait, wake_all};
use crate::calls::{Caller, begin};
use crate::files::new_file;
use crate::held::{Step, hold, keep};
use crate::pipes::{PIPE_BUF, emptied, grow, held, new_pipe_within, parts, put_in};
use crate::waits::wake_for;
use abi::layout::{Domain, Errno, FileKind, SocketType, datagram, feature};
use abi::questions::Ready;
use abi::{Answer, Refusal, Reply, Stop};
use ground::ids::{FileId, PipeId, SocketId};
use ground::lock::{self, Locked};
use ground::packed::Packed;
use ground::tables::area::STAGE_BYTES;
use ground::tables::files::{File, FileFlags};
use ground::tables::processes::Pid;
use ground::tables::sockets::{Marks, Shut, Socket};

const HEAD_BYTES: u32 = datagram::WORDS;
/// By IPv4, and by IPv6.
const LONGEST: u32 = feature::LONGEST_DATAGRAM as u32;
const LONGEST6: u32 = feature::LONGEST_DATAGRAM6 as u32;
// Where the port begins in the word of the length, and the process in that of the domain.
const PORT: u32 = feature::DATAGRAM_PORT_BIT as u32;
const PID: u32 = feature::DATAGRAM_PID_BIT as u32;
/// Each one takes whole words.
#[inline(always)]
fn room_for(length: u32) -> u32 {
    HEAD_BYTES + length.next_multiple_of(4)
}
#[inline(always)]
fn put_word(pipe: PipeId, position: u32, value: u32) {
    parts(pipe, position, 4).0.put_word(0, value);
}
#[inline(always)]
fn word_at(pipe: PipeId, position: u32) -> u32 {
    parts(pipe, position, 4).0.word(0)
}

// Sending

/// Where a datagram goes: to an `Address`, or with this to the peer of the socket.
const TO_PEER: u32 = u32::MAX;

/// Sends one datagram. `bytes` is all that the call still has, and as much of it as one step takes is on the stage. Answers how much
/// that was.
#[unsafe(no_mangle)]
pub extern "C" fn send(caller: u32, fd: i32, bytes: u32, how: u32, to: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    let step = Step(how);
    lock::with_hot(&mut outside, me.worker, |locked| {
        let (file, socket) = socket_of(me, fd, step)?;
        let row = socket.row();
        if !row.kind().is(SocketType::Dgram) {
            return Err(Refusal::from(Errno::EPROTOTYPE));
        }
        let to = if to == TO_PEER {
            None
        } else {
            Some(Address::from_number(to))
        };
        let longest = if is_by_ipv4(row, to) {
            LONGEST
        } else {
            LONGEST6
        };
        if bytes > longest {
            return Err(Errno::EMSGSIZE.into());
        }
        let is_last = bytes <= STAGE_BYTES;
        let from = if step.is_later() || !is_last {
            Source::Pipe(collect(locked, caller, file, bytes, step).unpack()?)
        } else {
            Source::Stage
        };
        if is_last {
            let length = match from {
                Source::Pipe(collected) => held(collected.row()),
                Source::Stage => bytes,
            };
            deliver(locked, row, me.process.pid().get(), from, length, to)?;
        }
        Ok(bytes.min(STAGE_BYTES))
    })
    .into()
}
/// Whether a datagram goes out by IPv4, to this address or to the peer.
#[inline(always)]
fn is_by_ipv4(row: &Socket, to: Option<Address>) -> bool {
    let has_ipv4 = row.domain().is(Domain::Inet4) || row.marks().get().has(Marks::PEER_IPV4);
    to.map_or(has_ipv4, Address::is_ipv4)
}
/// Puts a part of a large one behind the others. The thread keeps the pipe for it as the second open file of its call, so it goes
/// with the call, however that ends. A call that begins has none yet, see `opened`.
#[inline(never)]
fn collect(
    me: Locked,
    caller: u32,
    file: FileId,
    bytes: u32,
    step: Step,
) -> Packed<Result<PipeId, Refusal>> {
    Packed::new(add_part(me, Caller::of(caller), file, bytes, step))
}
#[inline(always)]
fn add_part(
    me: Locked,
    caller: Caller,
    file: FileId,
    bytes: u32,
    step: Step,
) -> Result<PipeId, Refusal> {
    let own = caller.thread.uses_too();
    let pipe = if step.is_later() {
        own.get().ok_or(Errno::ENOBUFS)?.row().pipe().get()
    } else {
        let pipe = new_pipe_within(me).ok_or(Errno::ENOBUFS)?;
        // Nobody reads it but the last step.
        me.set(pipe.row().readers(), 0);
        let flags = FileFlags::new(0, 0, false);
        let open = new_file(me, caller, FileKind::PipeWrite, flags, |new| {
            me.fill(new.field(File::pipe), pipe)
        })?;
        me.set(open.row().refs(), 1);
        me.set(own, Some(open));
        hold(me, caller, file);
        pipe
    };
    let part = bytes.min(STAGE_BYTES);
    match put_in(me, pipe, part, true) {
        Some(_) => Ok(pipe),
        None => Err(Errno::ENOBUFS.into()),
    }
}
#[derive(Clone, Copy)]
enum Source {
    Stage,
    /// From its beginning on. It has not gone around yet.
    Pipe(PipeId),
}
#[inline(always)]
fn deliver(
    me: Locked,
    row: &Socket,
    pid: Pid,
    from: Source,
    length: u32,
    to: Option<Address>,
) -> Result<(), Errno> {
    if let Some(error) = row.error().get() {
        return Err(told(me, row, error));
    }
    let marks = row.marks().get();
    let port = to.map_or(row.peer_port().get(), Address::port);
    if to.is_some_and(|to| !to.is_for(row)) {
        return Err(Errno::EAFNOSUPPORT);
    }
    if port == 0 {
        return Err(Errno::EDESTADDRREQ);
    }
    let is_ipv4 = is_by_ipv4(row, to);
    let heard = if is_ipv4 {
        Marks::HEARS_IPV4
    } else {
        Marks::HEARS_IPV6
    };
    if to.is_some_and(|to| !to.is_local() || !marks.has(heard)) {
        return Err(Errno::ENETUNREACH);
    }
    have_port(me, row, SocketType::Dgram, port);
    let Some(target) = at_port(port, heard, SocketType::Dgram, Purpose::Talk, None) else {
        if row.peer_port().is(port) && marks.has(Marks::PEER_IPV4) == is_ipv4 {
            me.set(row.error(), Some(Errno::ECONNREFUSED));
            wake_all(me, row);
        }
        return Ok(());
    };
    // One that is connected hears of nobody else.
    let only = target.row().peer_port().get();
    let is_peer =
        row.port().is(only) && target.row().marks().get().has(Marks::PEER_IPV4) == is_ipv4;
    if only == 0 || is_peer {
        let sender = Sender {
            port: row.port().get(),
            pid,
            is_ipv4,
        };
        put_down(me, target, sender, from, length);
    }
    Ok(())
}
/// What a datagram says about where it came from.
#[derive(Clone, Copy)]
struct Sender {
    port: u32,
    pid: Pid,
    is_ipv4: bool,
}
#[inline(always)]
fn put_down(me: Locked, target: SocketId, sender: Sender, from: Source, length: u32) {
    let Some(pipe) = target.row().incoming().get() else {
        return;
    };
    let row = pipe.row();
    let there = held(row);
    let wanted = room_for(length);
    if row.bytes().get() - there < wanted {
        grow(me, pipe);
    }
    if row.bytes().get() - there < wanted {
        return;
    }
    let head = row.head().get();
    let domain = if sender.is_ipv4 {
        Domain::Inet4
    } else {
        Domain::Inet6
    };
    let (length_at, domain_at) = (datagram::LENGTH, datagram::DOMAIN);
    put_word(
        pipe,
        head.wrapping_add(length_at),
        length | sender.port << PORT,
    );
    let whose = (sender.pid.0 as u32) << PID;
    put_word(pipe, head.wrapping_add(domain_at), domain as u32 | whose);
    let (first, rest) = parts(pipe, head.wrapping_add(HEAD_BYTES), length);
    let source = match from {
        Source::Stage => me.worker().area().stage(),
        Source::Pipe(own) => parts(own, own.row().tail().get(), length).0,
    };
    first.take(source.part(0, first.len()));
    rest.take(source.part(first.len(), rest.len()));
    me.add_hot(row.head(), wanted as i32);
    wake_for(me, row.read_wait(), Ready::READ);
}

// Receiving

/// A word from the head of the first datagram that waits, or 0 when there is none.
#[inline(always)]
fn word_of_first(row: &Socket, place: u32) -> u32 {
    match row.incoming().get() {
        Some(pipe) if held(pipe.row()) > 0 => {
            word_at(pipe, pipe.row().tail().get().wrapping_add(place))
        }
        _ => 0,
    }
}
/// The process that has sent the first datagram that waits, or none.
pub fn sender_of_first(row: &Socket) -> Pid {
    Pid((word_of_first(row, datagram::DOMAIN) >> PID) as i32)
}
/// How long it is, or 0 when none waits.
#[inline(always)]
pub fn length_of_first(row: &Socket) -> u32 {
    word_of_first(row, datagram::LENGTH) & ((1 << PORT) - 1)
}

/// A part of the first datagram onto the stage, from `from` on. `bytes` is all that the call still wants. The last step takes the
/// datagram away, with whatever nobody wanted.
///
/// The number that comes back is the length of the whole datagram, and from bit `PORT` on the port of whoever has sent it. The answer is the `Form` of the sender's address. Both are 0 when there is
/// nothing and nothing to wait for. After a first step that means that somebody else has taken the datagram meanwhile.
#[unsafe(no_mangle)]
pub extern "C" fn receive(caller: u32, fd: i32, bytes: u32, how: u32, from: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    let step = Step(how);
    let came = lock::with_hot(&mut outside, me.worker, |locked| {
        let (file, socket) = socket_of(me, fd, step)?;
        let row = socket.row();
        if !row.kind().is(SocketType::Dgram) {
            return Err(Errno::EPROTOTYPE.into());
        }
        if from == 0
            && let Some(error) = row.error().get()
        {
            return Err(told(locked, row, error).into());
        }
        let pipe = row
            .incoming()
            .get()
            .unwrap_or_else(|| ground::broken(ground::Place::SocketWithoutPipe, socket.index()));
        let queue = pipe.row();
        let last = me.area().position();
        let tail = queue.tail().get();
        let is_other = from > 0 && last.get() != tail as f64;
        let is_empty = held(queue) == 0;
        if is_other || is_empty && row.shut().get().has(Shut::READ) {
            return Ok((0, 0));
        }
        if is_empty {
            let list = queue.read_wait();
            return Err(wait(locked, me, file, step, list, row.receive_limit()));
        }
        let told = word_at(pipe, tail.wrapping_add(datagram::LENGTH));
        let length = told & ((1 << PORT) - 1);
        let domain = word_at(pipe, tail.wrapping_add(datagram::DOMAIN)) & ((1 << PID) - 1);
        let form = Form::of(row, domain == Domain::Inet4 as u32);
        let wanted = bytes.min(length.saturating_sub(from));
        let count = wanted.min(STAGE_BYTES);
        let stage = me.area().stage();
        let (first, rest) = parts(pipe, tail.wrapping_add(HEAD_BYTES + from), count);
        stage.take(first);
        stage.part(first.len(), rest.len()).take(rest);
        if count < wanted {
            last.put(tail as f64);
            keep(locked, me, file, step);
        } else if !step.is_peek() {
            locked.add_hot(queue.tail(), room_for(length) as i32);
            if held(queue) == 0 {
                emptied(locked, queue);
            }
        }
        Ok::<_, Stop>((told, form as i32))
    });
    match came {
        Ok((told, form)) => Reply::with(Answer::from_number(form), told),
        Err(stop) => Err::<u32, Stop>(stop).into(),
    }
}
const _: () = assert!(LONGEST6 < 1 << PORT && PIPE_BUF <= STAGE_BYTES);
// The longest one fits into a pipe with its head.
const _: () = assert!(HEAD_BYTES + LONGEST6.next_multiple_of(4) <= 1 << 16);
