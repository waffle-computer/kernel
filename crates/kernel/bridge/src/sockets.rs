//! The calls of `runtime_net` but for those that move bytes, see docs/host-abi.md. Each answers an errno, or 0.
//!
//! A program hears that an address of its own is wrong before anything has happened. Only what `fd` is comes before that.
use crate::program::Span;
use crate::starts::Starts;
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::waits::{Handled, Tries};
use crate::{Here, errno_of, once_free, replied};
use abi::layout::kernel::NONE;
use abi::layout::{Domain, Errno, Protocol, SocketType, socket, socket_flag, socket_wire};
use abi::{Failure, StopOf, start};

mod kernel {
    use abi::{Answer, Reply};
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn socket_type(caller: u32, fd: i32) -> Answer;
        pub safe fn socket(caller: u32, domain: i32, ways: i32) -> Answer;
        pub safe fn socket_pair(caller: u32, ways: i32) -> Answer;
        pub safe fn bind(caller: u32, fd: i32, bytes: u32, start: i32) -> Answer;
        pub safe fn listen(caller: u32, fd: i32, backlog: i32) -> Answer;
        pub safe fn connect(caller: u32, fd: i32, bytes: u32, how: u32, start: i32) -> Reply;
        pub safe fn accept(caller: u32, fd: i32, ways: i32, how: u32) -> Reply;
        pub safe fn name_of(caller: u32, fd: i32, of_peer: bool) -> Answer;
        pub safe fn option(caller: u32, fd: i32, level: i32, name: i32) -> Answer;
        pub safe fn set_option(caller: u32, fd: i32, level: i32, name: i32, bytes: u32) -> Answer;
        pub safe fn shutdown(caller: u32, fd: i32, how: i32) -> Answer;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "runtime_net.socket"]
        pub safe fn socket(domain: i32, kind: i32, protocol: i32, out: u32) -> i32;
        #[link_name = "runtime_net.socketpair"]
        pub safe fn socketpair(domain: i32, kind: i32, protocol: i32, out: u32) -> i32;
        #[link_name = "runtime_net.bind"]
        pub safe fn bind(fd: i32, at: u32, bytes: u32) -> i32;
        #[link_name = "runtime_net.listen"]
        pub safe fn listen(fd: i32, backlog: i32) -> i32;
        #[link_name = "runtime_net.connect"]
        pub safe fn connect(fd: i32, at: u32, bytes: u32) -> i32;
        #[link_name = "runtime_net.accept4"]
        pub safe fn accept4(fd: i32, at: u32, bytes: u32, flags: i32, out: u32) -> i32;
        #[link_name = "runtime_net.getsockname"]
        pub safe fn getsockname(fd: i32, at: u32, bytes: u32) -> i32;
        #[link_name = "runtime_net.getpeername"]
        pub safe fn getpeername(fd: i32, at: u32, bytes: u32) -> i32;
        #[link_name = "runtime_net.getsockopt"]
        pub safe fn getsockopt(fd: i32, level: i32, name: i32, at: u32, bytes: u32) -> i32;
        #[link_name = "runtime_net.setsockopt"]
        pub safe fn setsockopt(fd: i32, level: i32, name: i32, at: u32, bytes: u32) -> i32;
        #[link_name = "runtime_net.shutdown"]
        pub safe fn shutdown(fd: i32, how: i32) -> i32;
    }
}

const WORD: u32 = size_of::<u32>() as u32;

/// The end of a call that needs no more than one of the kernel.
#[inline(always)]
fn told<T>(call: Call, came: Here<T>, make: impl FnOnce() -> i32) -> Done {
    match came {
        Some(came) => finish(call, 0, errno_of(came)),
        None => elsewhere(call, 0, 0, make),
    }
}
/// Which type of socket it is, or why it is none.
#[inline(always)]
pub fn socket_type(fd: i32) -> Here<u32> {
    once_free(|| kernel::socket_type(caller(), fd))
}
/// An address of the program is not in its memory. When `fd` is no socket, the program hears of that instead.
#[inline(never)]
fn errno_without_place(fd: i32) -> i32 {
    match socket_type(fd) {
        Some(Err(failure)) => failure.number(),
        _ => Errno::EFAULT as i32,
    }
}
#[inline(always)]
pub fn no_place<T>(fd: i32) -> Here<T> {
    Some(Err(Failure::of(errno_without_place(fd))))
}

// Making them

#[unsafe(export_name = "runtime_net.socket")]
pub extern "C" fn socket(domain: i32, kind: i32, protocol: i32, out: u32) -> Done {
    told(Call::Socket, make(domain, kind, protocol, out), || {
        slow::socket(domain, kind, protocol, out)
    })
}
#[inline(always)]
fn make(domain: i32, kind: i32, protocol: i32, out: u32) -> Here<()> {
    turns(0);
    let Some(out) = Span::of(out, WORD) else {
        return Some(Err(Errno::EFAULT.into()));
    };
    if let Some(errno) = wrong_kind(domain, kind & socket_flag::BASE, protocol) {
        return Some(Err(errno.into()));
    }
    let made = once_free(|| kernel::socket(caller(), domain, kind))?;
    Some(made.map(|fd| out.put_word::<0>(fd)))
}
/// Why nobody can make such a socket.
#[inline(always)]
fn wrong_kind(domain: i32, kind: i32, protocol: i32) -> Option<Errno> {
    let is_unix = domain == Domain::Unix as i32;
    if !is_unix && domain != Domain::Inet4 as i32 && domain != Domain::Inet6 as i32 {
        return Some(Errno::EAFNOSUPPORT);
    }
    let only = if kind == SocketType::Stream as i32 {
        Protocol::Tcp
    } else if kind == SocketType::Dgram as i32 && !is_unix {
        Protocol::Udp
    } else {
        return Some(Errno::ENOTSUP);
    };
    if protocol == Protocol::Any as i32 || protocol == only as i32 {
        None
    } else {
        Some(Errno::EPROTONOSUPPORT)
    }
}
#[unsafe(export_name = "runtime_net.socketpair")]
pub extern "C" fn socketpair(domain: i32, kind: i32, protocol: i32, out: u32) -> Done {
    told(Call::SocketPair, make_pair(domain, kind, out), || {
        slow::socketpair(domain, kind, protocol, out)
    })
}
#[inline(always)]
fn make_pair(domain: i32, kind: i32, out: u32) -> Here<()> {
    const BYTES: u32 = 8;
    turns(0);
    let Some(out) = Span::of(out, BYTES) else {
        return Some(Err(Errno::EFAULT.into()));
    };
    let is_known =
        domain == Domain::Unix as i32 && kind & socket_flag::BASE == SocketType::Stream as i32;
    if !is_known {
        return Some(Err(Errno::ENOTSUP.into()));
    }
    let made = once_free(|| kernel::socket_pair(caller(), kind))?;
    Some(made.map(|ends| {
        out.put_word::<0>(ends & 0xffff);
        out.put_word::<4>(ends >> 16);
    }))
}

// Names

/// Where a program wants to have an address: the room for it, and the word that says how much room that is and then how long the
/// address is. A program that doesn't want it says 0 for both.
#[derive(Clone, Copy)]
pub struct NamePlace {
    room: Span,
    length: Span,
}
impl NamePlace {
    /// Nothing when it is not in the memory.
    #[inline(always)]
    pub fn of(at: u32, length_at: u32) -> Option<NamePlace> {
        /// The domain, and the longest name of a Unix socket.
        const LONGEST: u32 = 1 + socket::PENDING_FIRST - socket::NAME;
        let length = Span::of(length_at, WORD)?;
        let room = if at == 0 && length_at == 0 {
            0
        } else {
            length.word::<0>().min(LONGEST)
        };
        Some(NamePlace {
            room: Span::of(at, room)?,
            length,
        })
    }
    #[inline(always)]
    pub fn is_wanted(self) -> bool {
        self.length.unless_at_zero().is_some()
    }
    /// The same for a call that is made only for the address. So the program has to say where that goes, and how long it is.
    #[inline(always)]
    fn must_put(self, bytes: u32) -> Result<(), Failure> {
        let has_place = self.room.unless_at_zero().is_some() || self.room.bytes() == 0;
        if !self.is_wanted() || !has_place {
            return Err(Errno::EFAULT.into());
        }
        self.put(bytes);
        Ok(())
    }
    /// The address on the stage, which has `bytes` bytes, as far as there is room.
    #[inline(always)]
    pub fn put(self, bytes: u32) {
        if self.is_wanted() {
            self.room.first(bytes).fill_from_stage();
        }
        self.put_length(bytes);
    }
    #[inline(always)]
    pub fn put_length(self, bytes: u32) {
        if let Some(length) = self.length.unless_at_zero() {
            length.put_word::<0>(bytes);
        }
    }
}
/// Puts an address of the program onto the stage. Answers how long it is, or what the kernel takes as one that is not in the memory.
#[inline(always)]
pub fn staged_address(at: u32, bytes: u32) -> u32 {
    const NOWHERE: u32 = u32::MAX;
    let Some(address) = Span::of(at, bytes) else {
        return NOWHERE;
    };
    // The kernel looks at the length first, so of one that is too long any part will do.
    address
        .first(socket_wire::LONGEST_ADDRESS as u32)
        .to_stage();
    bytes
}

#[unsafe(export_name = "runtime_net.bind")]
pub extern "C" fn bind(fd: i32, at: u32, bytes: u32) -> Done {
    told(Call::Bind, bind_to(fd, at, bytes), || {
        slow::bind(fd, at, bytes)
    })
}
#[inline(always)]
fn bind_to(fd: i32, at: u32, bytes: u32) -> Here<u32> {
    turns(0);
    Starts::at(start::AT_CWD).find(|start, _| {
        // Others use the stage while this one waits, so the address goes there each time.
        let staged = staged_address(at, bytes);
        kernel::bind(caller(), fd, staged, start).result()
    })
}
#[unsafe(export_name = "runtime_net.getsockname")]
pub extern "C" fn getsockname(fd: i32, at: u32, bytes: u32) -> Done {
    told(Call::OwnName, tell_name(fd, at, bytes, false), || {
        slow::getsockname(fd, at, bytes)
    })
}
#[unsafe(export_name = "runtime_net.getpeername")]
pub extern "C" fn getpeername(fd: i32, at: u32, bytes: u32) -> Done {
    told(Call::PeerName, tell_name(fd, at, bytes, true), || {
        slow::getpeername(fd, at, bytes)
    })
}
#[inline(always)]
fn tell_name(fd: i32, at: u32, bytes: u32, of_peer: bool) -> Here<()> {
    turns(0);
    let Some(place) = NamePlace::of(at, bytes) else {
        return no_place(fd);
    };
    let told = once_free(|| kernel::name_of(caller(), fd, of_peer))?;
    Some(told.and_then(|length| place.must_put(length)))
}

// Connections

#[unsafe(export_name = "runtime_net.listen")]
pub extern "C" fn listen(fd: i32, backlog: i32) -> Done {
    turns(0);
    let listening = once_free(|| kernel::listen(caller(), fd, backlog));
    told(Call::Listen, listening, || slow::listen(fd, backlog))
}
#[unsafe(export_name = "runtime_net.connect")]
pub extern "C" fn connect(fd: i32, at: u32, bytes: u32) -> Done {
    told(Call::Connect, connect_to(fd, at, bytes), || {
        slow::connect(fd, at, bytes)
    })
}
#[inline(always)]
fn connect_to(fd: i32, at: u32, bytes: u32) -> Here<u32> {
    turns(0);
    // In the second place, because the first one has the socket while this waits for the other side.
    let mut starts = Starts::of_two(NONE, start::AT_CWD);
    Tries::new(Handled::Restarts).until_over_on(fd, |how| {
        let came = starts.find(|_, start| {
            // Others use the stage while this one waits, so the address goes there each time.
            let staged = staged_address(at, bytes);
            let reply = kernel::connect(caller(), fd, staged, how, start);
            match reply.result() {
                Err(StopOf::Refused(refusal)) => Err(refusal),
                _ => Ok(reply),
            }
        });
        replied(came)
    })
}
#[unsafe(export_name = "runtime_net.accept4")]
pub extern "C" fn accept4(fd: i32, at: u32, bytes: u32, flags: i32, out: u32) -> Done {
    told(Call::Accept, accept(fd, at, bytes, flags, out), || {
        slow::accept4(fd, at, bytes, flags, out)
    })
}
#[inline(always)]
fn accept(fd: i32, at: u32, bytes: u32, flags: i32, out: u32) -> Here<()> {
    turns(0);
    let (Some(place), Some(out)) = (NamePlace::of(at, bytes), Span::of(out, WORD)) else {
        return no_place(fd);
    };
    let accepted =
        Tries::new(Handled::Restarts).until_over(|how| kernel::accept(caller(), fd, flags, how))?;
    Some(accepted.map(|told| {
        place.put(told >> 16);
        if let Some(out) = out.unless_at_zero() {
            out.put_word::<0>(told & 0xffff);
        }
    }))
}
#[unsafe(export_name = "runtime_net.shutdown")]
pub extern "C" fn shutdown(fd: i32, how: i32) -> Done {
    turns(0);
    let ended = once_free(|| kernel::shutdown(caller(), fd, how));
    told(Call::Shutdown, ended, || slow::shutdown(fd, how))
}

// Options

/// The longest value of one: a time limit.
const LONGEST_VALUE: u32 = socket_wire::TIMEVAL_BYTES as u32;

#[unsafe(export_name = "runtime_net.getsockopt")]
pub extern "C" fn getsockopt(fd: i32, level: i32, name: i32, at: u32, bytes: u32) -> Done {
    told(Call::GetOption, option(fd, level, name, at, bytes), || {
        slow::getsockopt(fd, level, name, at, bytes)
    })
}
/// The value, or as much of it as the program has room for.
#[inline(always)]
fn option(fd: i32, level: i32, name: i32, at: u32, length_at: u32) -> Here<()> {
    turns(0);
    let Some(length) = Span::of(length_at, WORD) else {
        return no_place(fd);
    };
    let Some(room) = Span::of(at, length.word::<0>().min(LONGEST_VALUE)) else {
        return no_place(fd);
    };
    let told = once_free(|| kernel::option(caller(), fd, level, name))?;
    Some(told.map(|bytes| {
        let value = room.first(bytes);
        value.fill_from_stage();
        length.put_word::<0>(value.bytes());
    }))
}
#[unsafe(export_name = "runtime_net.setsockopt")]
pub extern "C" fn setsockopt(fd: i32, level: i32, name: i32, at: u32, bytes: u32) -> Done {
    told(
        Call::SetOption,
        set_option(fd, level, name, at, bytes),
        || slow::setsockopt(fd, level, name, at, bytes),
    )
}
#[inline(always)]
fn set_option(fd: i32, level: i32, name: i32, at: u32, bytes: u32) -> Here<u32> {
    turns(0);
    // One that is not in the memory is as wrong as one without a value.
    let staged = Span::of(at, bytes).map_or(0, |value| {
        value.first(LONGEST_VALUE).to_stage();
        bytes
    });
    once_free(|| kernel::set_option(caller(), fd, level, name, staged))
}
