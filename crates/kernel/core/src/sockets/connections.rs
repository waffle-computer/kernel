//! Connections: `listen`, `connect` and `accept`. TCP connects locally once the listener has room, and
//! on another computer when the gateway reports success.
use super::names::{self, HOST, find, have_port, have_port_to_listen, is_path, kind_of, parse};
use super::paths::at_path;
use super::peers;
use super::{
    AT_ONCE, Ways, connect_to, create, fail, give, never_waits, pending, socket_of, tell_listeners,
    wait, with_socket,
};
use crate::calls::{AT_CWD, Caller, begin};
use crate::held::Step;
use crate::pipes::new_pipe_within;
use crate::waits::{may_wait, wake_for, wake_waiters};
use crate::watches::follow;
use abi::layout::{Domain, Errno, SocketState, SocketType, socket_wire};
use abi::questions::Ready;
use abi::{Answer, Reply, Stop};
use ground::ids::{FileId, Owner, SocketId};
use ground::lock::{self, Locked};
use ground::tables::files::WaitSite;
use ground::tables::sockets::{Marks, Network, Shut, Socket};

/// Others may connect from now on, and so many of them wait until somebody accepts them.
#[unsafe(no_mangle)]
pub extern "C" fn listen(caller: u32, fd: i32, backlog: i32) -> Answer {
    with_socket(caller, fd, |me, caller, socket| {
        start_listening(me, socket, backlog)?;
        // Each listen that succeeds says who the next clients are connected to.
        if socket.row().domain().is(Domain::Unix) {
            peers::remember(me, socket.row(), caller.process);
        }
        Ok(())
    })
    .into()
}
#[inline(always)]
fn start_listening(me: Locked, socket: SocketId, backlog: i32) -> Result<(), Errno> {
    let row = socket.row();
    if row.kind().is(SocketType::Dgram) {
        return Err(Errno::ENOTSUP);
    }
    let is_new = row.state().is(SocketState::New);
    if !is_new && !row.state().is(SocketState::Listening) {
        return Err(Errno::EINVAL);
    }
    let is_unix = row.domain().is(Domain::Unix);
    if is_unix && row.name_length().is(0) {
        return Err(Errno::EINVAL);
    }
    if is_new && !is_unix {
        have_port_to_listen(me, socket)?;
    }
    let was_full = row.queued().get() >= row.backlog().get();
    // One more than the program says, as on Linux. There a number below zero is a large one too.
    me.set(row.backlog(), (backlog as u32).min(SocketId::MOST) + 1);
    if !is_new {
        if row.pending_first().get().is_some() {
            pending::admit(me, row)?;
        }
        // A Unix client or a page dial can be waiting on the listener itself.
        if was_full {
            wake_waiters(me, row.wait());
        }
        return Ok(());
    }
    pending::retire(me, socket);
    begin_listening(me, row);
    Ok(())
}
/// Answers a number that no other listener ever has.
#[inline(never)]
pub fn begin_listening(me: Locked, row: &Socket) -> i32 {
    let number = Network::number().get().wrapping_add(1);
    me.set(Network::number(), number);
    // A local one is found by the number of its file.
    if !row.domain().is(Domain::Unix) {
        me.set(row.inode(), number);
    }
    me.set(row.state(), SocketState::Listening);
    tell_listeners(me, row);
    number
}

/// The address is on the stage and has `bytes` bytes. If it is a relative path, that starts at `start`.
#[unsafe(no_mangle)]
pub extern "C" fn connect(caller: u32, fd: i32, bytes: u32, how: u32, start: i32) -> Reply {
    connect_by(caller, fd, bytes, Step(how), start, None)
}
/// The same for the page, to the listener with this number and to no other, also when another one has its port by now. When it
/// answers `NOT_YET`, the page makes it again once it was woken.
#[unsafe(no_mangle)]
pub extern "C" fn dial(caller: u32, fd: i32, bytes: u32, server: i32) -> Answer {
    connect_by(caller, fd, bytes, AT_ONCE, AT_CWD, Some(server))
        .words()
        .0
}
#[inline(never)]
fn connect_by(
    caller: u32,
    fd: i32,
    bytes: u32,
    step: Step,
    start: i32,
    server: Option<i32>,
) -> Reply {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let (file, socket) = socket_of(me, fd, step)?;
        let try_ = Try {
            caller,
            me,
            file,
            step,
            bytes,
            start,
            server,
        };
        try_.connect(locked, socket).map(|()| 0)
    })
    .into()
}
/// One try of a `connect`.
#[derive(Clone, Copy)]
struct Try {
    caller: u32,
    me: Caller,
    file: FileId,
    step: Step,
    bytes: u32,
    /// Where a relative path starts.
    start: i32,
    /// The number of the only listener that will do, if there is one.
    server: Option<i32>,
}
impl Try {
    #[inline(always)]
    fn connect(self, me: Locked, socket: SocketId) -> Result<(), Stop> {
        let row = socket.row();
        let site = self.me.thread.wait_list().get();
        if self.step.is_again() && site == WaitSite::DISCONNECTED {
            return Err(Errno::EPIPE.into());
        }
        let address = match parse(me.worker(), self.bytes).unpack() {
            Err(Errno::EAFNOSUPPORT) if row.kind().is(SocketType::Dgram) && self.is_to_nobody() => {
                let marks = row.marks().get().without(Marks::PEER_IPV4);
                me.set(row.marks(), marks);
                me.set(row.peer_port(), 0);
                return Ok(());
            }
            address => address?,
        };
        if !address.is_for(row) {
            return Err(Errno::EAFNOSUPPORT.into());
        }
        let named = if is_path(me.worker(), self.bytes) {
            Some(at_path(me.quiet(), self.caller, self.start, self.bytes).unpack()?)
        } else {
            None
        };
        if row.kind().is(SocketType::Dgram) {
            if !address.is_local() || !row.marks().get().has(address.heard_by()) {
                return Err(Errno::ENETUNREACH.into());
            }
            have_port(me, row, SocketType::Dgram, address.port());
            talk_to(me, row, address);
            return Ok(());
        }
        let slept = self.step.is_again() && site.connecting() == Some(socket);
        // A waiting connect still needs the result even after a sibling returned.
        if slept && pending::failed(row) {
            return Err(pending::take_failure(me, socket).into());
        }
        match row.state().get() {
            Some(SocketState::New) if row.marks().get().has(address.heard_by()) => {}
            Some(SocketState::New) => return Err(Errno::ENETUNREACH.into()),
            Some(SocketState::Connecting) => return Err(self.wait_for_answer(me, socket)),
            Some(SocketState::Connected) => return Ok(hear_of_connection(me, row, slept)?),
            Some(SocketState::Refused) if row.connectors().is(0) => {
                return Err(pending::take_failure(me, socket).into());
            }
            Some(SocketState::Refused) => return Err(Errno::EALREADY.into()),
            Some(SocketState::Listening) if !address.is_unix() => {
                return Err(Errno::EISCONN.into());
            }
            _ => return Err(Errno::EINVAL.into()),
        }
        pending::retire(me, socket);
        let listener = match named {
            Some(_) => named,
            None if address.is_local() => {
                find(me.worker(), address, self.bytes, SocketType::Stream)
                    .filter(|&it| self.wants(it))
            }
            None => Some(gateway_of(self.me).ok_or(Errno::ENETUNREACH)?),
        };
        let listener = listener.filter(|listener| takes_connections(listener.row()));
        let Some(listener) = listener else {
            return Err(self.refuse(me, row).into());
        };
        let there = listener.row();
        let full = there.queued().get() >= there.backlog().get();
        // The page retries its own dial. A Unix connect waits on the listener, never on a TCP handshake.
        if full && (self.server.is_some() || address.is_unix() || !address.is_local()) {
            return Err(self.wait(me, there, row));
        }
        self.reach(me, socket, listener, address, full)
    }
    #[inline(always)]
    fn wants(self, listener: SocketId) -> bool {
        self.server
            .is_none_or(|number| listener.row().inode().is(number))
    }
    /// The address on the stage is none, so a datagram socket hears everybody again.
    #[inline(always)]
    fn is_to_nobody(self) -> bool {
        self.me.area().staged(0).byte(0) as i32 == socket_wire::NO_DOMAIN
    }
    /// Reserve both pipes even when TCP must wait. Moving the watches can fail here, so do it before sleeping.
    #[inline(always)]
    fn reach(
        self,
        me: Locked,
        socket: SocketId,
        listener: SocketId,
        address: names::Address,
        full: bool,
    ) -> Result<(), Stop> {
        let (row, there) = (socket.row(), listener.row());
        let is_out = !address.is_local();
        let domain = if is_out { row } else { there }.domain().get();
        let child =
            create(me, domain.unwrap_or(Domain::Inet4), SocketType::Stream).ok_or(Errno::ENFILE)?;
        let forth = new_pipe_within(me).ok_or(Errno::ENFILE)?;
        let back = new_pipe_within(me).ok_or(Errno::ENFILE)?;
        // Whoever holds the gateway learns from the port and the name where it is to go.
        let host = names::staged(me.worker(), HOST, address.host_bytes());
        if is_out {
            names::set_name(me, row, host);
        }
        // A new TCP handshake supersedes an unread reset from shutdown.
        if row.error().is(Some(Errno::ECONNRESET)) {
            me.set(row.error(), None);
        }
        connect_to(me, socket, child, back, forth, None);
        connect_to(me, child, socket, forth, back, Some(self.me.process));
        if address.is_unix() {
            peers::from_listener(me, row, there);
        } else {
            have_port(me, row, kind_of(row), address.port());
        }
        talk_to(me, row, address);
        let new = child.row();
        // As on Linux only a connection by TCP has these options of its listener. Linux also hands on `SO_PASSCRED` of a Unix one, which isn't here.
        if address.is_unix() {
            me.set(new.marks(), Marks::NONE);
        } else {
            let marks = there.marks().get().without(Marks::OF_LISTENER);
            me.set(
                new.marks(),
                marks.set_to(Marks::PEER_IPV4, address.is_ipv4()),
            );
            me.set(new.receive_limit(), there.receive_limit().get());
            me.set(new.send_limit(), there.send_limit().get());
            me.set(new.linger(), there.linger().get());
        }
        me.set(new.peer_port(), row.port().get());
        if is_out {
            me.set(new.port(), address.port());
            names::set_name(me, new, host);
            me.set(row.state(), SocketState::Connecting);
        } else {
            me.set(new.port(), there.port().get());
            let name = there.name().part(0, there.name_length().get());
            names::set_name(me, new, name);
        }
        if full {
            pending::reserve(me, listener, child, row);
        } else {
            enqueue(me, there, child);
            wake_for(me, there.wait(), Ready::READ);
        }
        follow(me, self.file)?;
        if !is_out && !full {
            return Ok(());
        }
        if self.is_impatient(row) {
            me.savepoint();
            return Err(Errno::EINPROGRESS.into());
        }
        Err(self.await_connection(me, socket, true))
    }
    /// It doesn't wait, or no longer.
    #[inline(always)]
    fn is_impatient(self, own: &Socket) -> bool {
        self.step.is_late()
            || self.file.row().flags().get().is_nonblocking()
            || never_waits(self.me, own.send_limit())
    }
    /// On the list of `there`, as long as the caller's own socket allows.
    #[inline(always)]
    fn wait(self, me: Locked, there: &Socket, own: &Socket) -> Stop {
        let list = there.wait();
        wait(me, self.me, self.file, self.step, list, own.send_limit())
    }
    #[inline(always)]
    fn await_connection(self, me: Locked, socket: SocketId, started: bool) -> Stop {
        let row = socket.row();
        let site = self.me.thread.wait_list();
        let previous = site.get();
        let stop = self.wait(me, row, row);
        if self.me.worker == Owner::PAGE || row.pending_on().is(None) {
            return stop;
        }
        let claim = if previous.connecting() == Some(socket) {
            previous
        } else {
            me.add(row.connectors(), 1);
            WaitSite::connect(socket, started)
        };
        me.set(site, claim);
        stop
    }
    #[inline(always)]
    fn wait_for_answer(self, me: Locked, socket: SocketId) -> Stop {
        let row = socket.row();
        if !may_wait(self.me, self.file, row.wait()) || never_waits(self.me, row.send_limit()) {
            return Errno::EALREADY.into();
        }
        if !self.step.is_late() {
            return self.await_connection(me, socket, false);
        }
        // Linux remembers whether this call started the handshake, even if both calls
        // have a send deadline. A later call on the same thread is a new attempt.
        if row.pending_on().get().is_some() && !self.me.thread.wait_list().get().started(socket) {
            return Errno::EALREADY.into();
        }
        Errno::EINPROGRESS.into()
    }
    /// Nobody listens there. As on Linux, where the answer comes only after a `connect` that does not wait has returned.
    #[inline(always)]
    fn refuse(self, me: Locked, row: &Socket) -> Errno {
        // A blocking connect can outlive the listener it waited on. Only a new nonblocking
        // connect defers the refusal, even if the descriptor changed flags during this wait.
        let waited = self.step.is_again() && !self.me.thread.wait_list().is(WaitSite::NONE);
        if waited || !self.is_impatient(row) || row.domain().is(Domain::Unix) {
            return Errno::ECONNREFUSED;
        }
        fail(me, row, Errno::ECONNREFUSED);
        me.savepoint();
        Errno::EINPROGRESS
    }
}
/// The port of the other side, and by which family it is reached.
#[inline(always)]
fn talk_to(me: Locked, row: &Socket, address: names::Address) {
    let marks = row.marks().get();
    me.set(row.peer_port(), address.port());
    me.set(
        row.marks(),
        marks.set_to(Marks::PEER_IPV4, address.is_ipv4()),
    );
}
/// Every connect already asleep on this attempt succeeds. A later call can hear success only once.
#[inline(always)]
fn hear_of_connection(me: Locked, row: &Socket, slept: bool) -> Result<(), Errno> {
    let marks = row.marks().get();
    if marks.has(Marks::FRESH) {
        me.set(row.marks(), marks.without(Marks::FRESH));
    } else if !slept {
        return Err(Errno::EISCONN);
    }
    Ok(())
}
/// It listens, and nobody has shut it down.
#[inline(always)]
fn takes_connections(row: &Socket) -> bool {
    row.state().is(SocketState::Listening) && !row.shut().get().has(Shut::READ)
}
/// Who takes the connections of this process to other computers.
#[inline(never)]
fn gateway_with(number: i32) -> Option<SocketId> {
    for socket in SocketId::first(SocketId::MOST) {
        let row = socket.row();
        if row.inode().is(number)
            && row.state().is(SocketState::Listening)
            && row.marks().get().has(Marks::GATEWAY)
        {
            return Some(socket);
        }
    }
    None
}
#[inline(always)]
fn gateway_of(me: Caller) -> Option<SocketId> {
    match me.process.gateway().get() {
        0 => None,
        number => gateway_with(number),
    }
}
#[inline(always)]
pub(super) fn enqueue(me: Locked, listener: &Socket, child: SocketId) {
    let place = match listener.last().get() {
        Some(last) => last.row().next(),
        None => listener.first(),
    };
    me.set(place, Some(child));
    me.set(listener.last(), Some(child));
    me.add(listener.queued(), 1);
}

/// The first connection that waits gets the first free descriptor. The address of its other side is on the stage then, and its
/// length above the descriptor.
#[unsafe(no_mangle)]
pub extern "C" fn accept(caller: u32, fd: i32, ways: i32, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    let step = Step(how);
    lock::with(&mut outside, me.worker, |locked| {
        let (file, listener) = socket_of(me, fd, step)?;
        let row = listener.row();
        if !row.state().is(SocketState::Listening) {
            let errno = if row.kind().is(SocketType::Dgram) {
                Errno::ENOTSUP
            } else {
                Errno::EINVAL
            };
            return Err(errno.into());
        }
        let Some(first) = row.first().get() else {
            let limit = row.receive_limit();
            let may_wait = may_wait(me, file, row.wait()) && !never_waits(me, limit);
            // On Linux too only a call that could wait hears that nobody will come.
            if row.shut().get().has(Shut::READ) && may_wait {
                return Err(Errno::EINVAL.into());
            }
            return Err(wait(locked, me, file, step, row.wait(), limit));
        };
        let was_full = row.queued().get() >= row.backlog().get();
        let next = first.row().next().get();
        locked.set(row.first(), next);
        if next.is_none() {
            locked.set(row.last(), None);
        }
        locked.add(row.queued(), -1);
        let new = give(locked, caller, first, Ways(ways)).unpack()?;
        if row.pending_first().get().is_some() {
            pending::admit(locked, row)?;
        }
        if was_full {
            wake_waiters(locked, row.wait());
        }
        let bytes = names::put_name(locked.worker(), first, true).map_or(0, |bytes| bytes.get());
        Ok::<_, Stop>(new.index() | bytes << 16)
    })
    .into()
}
