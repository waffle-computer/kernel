//! What a program asks of a socket and sets there. The values lie on the stage as the program has them in its memory.
use super::{Length, with_socket};
use abi::layout::{
    Domain, Errno, OptionLevel, Protocol, SocketOption, SocketState, SocketType, socket_wire,
};
use abi::{Answer, Numbered, Refusal};
use ground::bytes::Bytes;
use ground::lock::Locked;
use ground::tables::processes::{Gid, Pid, Uid};
use ground::tables::sockets::{Marks, Socket};
use ground::word::Word;

const WORD: u32 = 4;
const LINGER_BYTES: u32 = socket_wire::LINGER_BYTES as u32;
const TIMEVAL_BYTES: u32 = socket_wire::TIMEVAL_BYTES as u32;
/// Milliseconds.
const LONGEST_LIMIT: i64 = i32::MAX as i64;

/// An option, by what is behind it.
#[derive(Clone, Copy)]
enum Named {
    Mark(Marks),
    /// A time limit.
    Limit(&'static Word<u32>),
    Other(SocketOption),
}
impl Named {
    #[inline(always)]
    fn of(row: &'static Socket, level: i32, name: i32) -> Result<Named, Errno> {
        let level = OptionLevel::from_number(level);
        let domain = row.domain().get();
        if level == Some(OptionLevel::Socket) {
            return Named::of_any(row, name).ok_or(Errno::ENOPROTOOPT);
        }
        // Local ones have no options but those of every socket.
        if domain == Some(Domain::Unix) {
            return Err(Errno::ENOTSUP);
        }
        let is_nodelay = level == Some(OptionLevel::Tcp) && name == socket_wire::TCP_NODELAY;
        if is_nodelay && row.kind().is(SocketType::Stream) {
            return Ok(Named::Mark(Marks::NODELAY));
        }
        let is_only = level == Some(OptionLevel::Ipv6) && name == socket_wire::IPV6_V6ONLY;
        if is_only && domain == Some(Domain::Inet6) {
            return Ok(Named::Mark(Marks::V6ONLY));
        }
        Err(Errno::ENOPROTOOPT)
    }
    /// One that every socket has.
    #[inline(always)]
    fn of_any(row: &'static Socket, name: i32) -> Option<Named> {
        Some(match SocketOption::from_number(name)? {
            SocketOption::Reuseaddr => Named::Mark(Marks::REUSEADDR),
            SocketOption::Keepalive => Named::Mark(Marks::KEEPALIVE),
            SocketOption::Broadcast => Named::Mark(Marks::BROADCAST),
            SocketOption::Rcvtimeo => Named::Limit(row.receive_limit()),
            SocketOption::Sndtimeo => Named::Limit(row.send_limit()),
            other => Named::Other(other),
        })
    }
}

/// Puts the value of an option onto the stage, and answers how many bytes it has.
#[unsafe(no_mangle)]
pub extern "C" fn option(caller: u32, fd: i32, level: i32, name: i32) -> Answer {
    with_socket(caller, fd, |me, _, socket| {
        let row = socket.row();
        let named = Named::of(row, level, name)?;
        let to = me.worker().area().staged(0);
        let value = match named {
            Named::Mark(mark) => row.marks().get().has(mark) as i32,
            Named::Limit(limit) => {
                // As on Linux nobody can tell a socket that never waits from one without a limit.
                let time = match limit.get() {
                    Socket::NEVER_WAITS => 0,
                    time => time,
                };
                to.put_long(0, (time / 1000) as u64);
                to.put_long(8, (time % 1000 * 1000) as u64);
                return Ok(Length(TIMEVAL_BYTES));
            }
            Named::Other(SocketOption::Peercred) => return Ok(peer_credentials(row, to)),
            Named::Other(SocketOption::Linger) => {
                let seconds = row.linger().get().checked_sub(1);
                to.put_word(0, seconds.is_some() as u32);
                to.put_word(WORD, seconds.unwrap_or(0));
                return Ok(Length(LINGER_BYTES));
            }
            Named::Other(other) => value_of(me, row, other).ok_or(Errno::ENOPROTOOPT)?,
        };
        to.put_word(0, value as u32);
        Ok(Length(WORD))
    })
    .into()
}
/// The process, the user and the group. As on Linux only Unix sockets have them, and only once they listen or are connected.
/// TCP notes the process too, for the gateway.
#[inline(always)]
fn peer_credentials(row: &Socket, to: &Bytes) -> Length {
    const NOBODY: Pid = Pid(0);
    const UNKNOWN: u32 = u32::MAX;
    let pid = row.peer_pid().get();
    let (pid, uid, gid) = if row.domain().is(Domain::Unix) && pid != NOBODY {
        let (Uid(uid), Gid(gid)) = (row.peer_user().get(), row.peer_group().get());
        (pid, uid as u32, gid as u32)
    } else {
        (NOBODY, UNKNOWN, UNKNOWN)
    };
    to.put_word(0, pid.0 as u32);
    to.put_word(WORD, uid);
    to.put_word(2 * WORD, gid);
    Length(3 * WORD)
}
#[inline(always)]
fn value_of(me: Locked, row: &Socket, option: SocketOption) -> Option<i32> {
    let is_stream = row.kind().is(SocketType::Stream);
    Some(match option {
        SocketOption::Type => row.kind().raw().get(),
        SocketOption::Domain => row.domain().raw().get(),
        SocketOption::Error => {
            let error = row.error().raw().get();
            if error != 0 {
                me.set(row.error(), None);
            }
            error
        }
        SocketOption::Acceptconn => row.state().is(SocketState::Listening) as i32,
        SocketOption::Protocol if row.domain().is(Domain::Unix) => Protocol::Any as i32,
        SocketOption::Protocol if is_stream => Protocol::Tcp as i32,
        SocketOption::Protocol => Protocol::Udp as i32,
        SocketOption::Sndbuf | SocketOption::Rcvbuf => socket_wire::RING_BYTES,
        _ => return None,
    })
}

/// Sets an option to the value on the stage. The program has given `bytes` bytes, of which the first ones count.
#[unsafe(no_mangle)]
pub extern "C" fn set_option(caller: u32, fd: i32, level: i32, name: i32, bytes: u32) -> Answer {
    with_socket(caller, fd, |me, _, socket| {
        if bytes < WORD {
            return Err(Errno::EINVAL.into());
        }
        let row = socket.row();
        let named = Named::of(row, level, name)?;
        change(me, row, named, bytes).map_err(Refusal::from)
    })
    .into()
}
#[inline(always)]
fn change(me: Locked, row: &Socket, named: Named, bytes: u32) -> Result<(), Errno> {
    let value = me.worker().area().staged(0);
    let (mark, is_on) = match named {
        Named::Mark(mark) => (mark, value.word(0) != 0),
        Named::Other(SocketOption::Linger) if bytes < LINGER_BYTES => return Err(Errno::EINVAL),
        // Closing never waits here, so the only time that matters is none, and only for TCP.
        Named::Other(SocketOption::Linger) => {
            let (is_on, seconds) = (value.word(0) != 0, value.word(WORD));
            let told = if is_on { seconds.saturating_add(1) } else { 0 };
            me.set(row.linger(), told);
            let resets = is_on && seconds == 0 && !row.domain().is(Domain::Unix);
            (Marks::RESET, resets)
        }
        Named::Limit(_) if bytes != TIMEVAL_BYTES => return Err(Errno::EINVAL),
        Named::Limit(limit) => {
            let time = milliseconds(value.long(0) as i64, value.long(8) as i64)?;
            me.set(limit, time);
            return Ok(());
        }
        Named::Other(SocketOption::Sndbuf | SocketOption::Rcvbuf) => return Ok(()),
        Named::Other(_) => return Err(Errno::ENOPROTOOPT),
    };
    let mut marks = row.marks().get().set_to(mark, is_on);
    if mark == Marks::V6ONLY {
        if !row.port().is(0) {
            return Err(Errno::EINVAL);
        }
        marks = marks.set_to(Marks::HEARS_IPV4, !is_on);
    }
    me.set(row.marks(), marks);
    Ok(())
}
/// The limit that a program gives. As on Linux a time below zero is none at all, and only the microseconds can be wrong.
#[inline(always)]
fn milliseconds(seconds: i64, micros: i64) -> Result<u32, Errno> {
    if !(0..1_000_000).contains(&micros) {
        return Err(Errno::EDOM);
    }
    if seconds < 0 {
        return Ok(Socket::NEVER_WAITS);
    }
    let whole = seconds.min(LONGEST_LIMIT) * 1000 + (micros + 999) / 1000;
    Ok(whole.min(LONGEST_LIMIT) as u32)
}
