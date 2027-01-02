//! The names and ports of sockets. An address crosses in the form that programs give it: the domain, then the port with its high
//! byte first and the host, or a name. It lies on the stage, at its start.
use super::paths::bind_to_path;
use super::{Length, with_socket};
use crate::calls::{Caller, begin};
use abi::layout::{Domain, Errno, SocketState, SocketType, feature, socket_wire};
use abi::{Answer, Numbered, Refusal, Small};
use core::num::NonZeroU32;
use ground::bytes::Bytes;
use ground::ids::{Owner, SocketId};
use ground::lock::Locked;
use ground::packed::Packed;
use ground::tables::sockets::{Marks, Network, Socket};
use ground::word::Named;

/// Where the name begins, and where the host does.
pub const NAME: u32 = 1;
pub const HOST: u32 = 3;
const INET4_BYTES: u32 = socket_wire::INET4_BYTES as u32;
const INET6_BYTES: u32 = socket_wire::INET6_BYTES as u32;
/// The loopback network of IPv4 is everything that begins with this.
const LOOPBACK4: u32 = 127;
const ONE_BYTE: u32 = 0xff;
/// What stands before an address of IPv4 where one of IPv6 is wanted, in the second half of that.
const MAPPED: u64 = 0xffff_0000;
const FIRST_FREE_PORT: u32 = feature::FIRST_FREE_PORT as u32;
const LAST_PORT: u32 = feature::LAST_PORT as u32;
const DNS_PORT: u32 = socket_wire::DNS_PORT as u32;

/// What a program's address says, in one register: the port, the domain, whether it is this computer, and which family reaches it.
/// The name or the host is still on the stage.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub struct Address(u32);
impl Address {
    const DOMAIN: u32 = 16;
    const LOCAL: u32 = 1 << 20;
    const ANY: u32 = 1 << 21;
    const IPV4: u32 = 1 << 22;
    #[inline(always)]
    fn new(domain: Domain, port: u32) -> Address {
        Address(port | (domain as u32) << Address::DOMAIN)
    }
    /// With this bit of the above when `holds`.
    #[inline(always)]
    fn and_if(self, holds: bool, bit: u32) -> Address {
        Address(self.0 | if holds { bit } else { 0 })
    }
    /// As `address` has said it before.
    #[inline(always)]
    pub fn from_number(number: u32) -> Address {
        Address(number)
    }
    #[inline(always)]
    pub fn port(self) -> u32 {
        self.0 & LAST_PORT
    }
    #[inline(always)]
    fn is_of(self, domain: Domain) -> bool {
        self.0 >> Address::DOMAIN & 0xf == domain as u32
    }
    #[inline(always)]
    pub fn is_unix(self) -> bool {
        self.is_of(Domain::Unix)
    }
    /// How long the host is.
    #[inline(always)]
    pub fn host_bytes(self) -> u32 {
        if self.is_of(Domain::Inet4) { 4 } else { 16 }
    }
    /// Whether whoever uses it speaks IPv4. A socket for IPv6 can have such an address too: `::ffff:127.0.0.1`.
    #[inline(always)]
    pub fn is_ipv4(self) -> bool {
        self.0 & Address::IPV4 != 0
    }
    /// The sockets that can be reached with it.
    #[inline(always)]
    pub fn heard_by(self) -> Marks {
        if self.is_unix() {
            Marks::HEARS_LOCAL
        } else if self.is_ipv4() {
            Marks::HEARS_IPV4
        } else {
            Marks::HEARS_IPV6
        }
    }
    /// Whether a socket can have such an address, or talk to one.
    #[inline(always)]
    pub fn is_for(self, row: &Socket) -> bool {
        match row.domain().get() {
            Some(Domain::Unix) => self.is_unix(),
            Some(Domain::Inet4) => self.is_of(Domain::Inet4),
            Some(Domain::Inet6) | None => !self.is_unix(),
        }
    }
    /// Whether it is this computer, by its number or as a wildcard.
    #[inline(always)]
    pub fn is_local(self) -> bool {
        self.0 & Address::LOCAL != 0
    }
    /// Whether it stands for every address of this computer.
    #[inline(always)]
    pub fn is_any(self) -> bool {
        self.0 & Address::ANY != 0
    }
}
impl Small for Address {
    #[inline(always)]
    fn small(self) -> u32 {
        self.0
    }
}
/// Reads the address on the stage, which has `bytes` bytes.
#[inline(never)]
pub fn parse(worker: Owner, bytes: u32) -> Packed<Result<Address, Errno>> {
    Packed::new(read(worker, bytes))
}
#[inline(always)]
fn read(worker: Owner, bytes: u32) -> Result<Address, Errno> {
    /// The length of one that is not in the program's memory.
    const NOWHERE: u32 = u32::MAX;
    if bytes == NOWHERE {
        return Err(Errno::EFAULT);
    }
    if bytes == 0 {
        return Err(Errno::EINVAL);
    }
    if bytes > socket_wire::LONGEST_ADDRESS as u32 {
        return Err(Errno::ENAMETOOLONG);
    }
    let wire = worker.area().staged(0);
    let domain = Domain::from_number(wire.byte(0) as i32).ok_or(Errno::EAFNOSUPPORT)?;
    if domain == Domain::Unix {
        return Ok(Address::new(domain, 0).and_if(true, Address::LOCAL));
    }
    let is_v4 = domain == Domain::Inet4;
    if bytes < if is_v4 { INET4_BYTES } else { INET6_BYTES } {
        return Err(Errno::EINVAL);
    }
    let address = Address::new(domain, (wire.byte(1) as u32) << 8 | wire.byte(2) as u32);
    // `::1`, and an address of IPv4 in the form `::ffff:127.0.0.1`.
    const LOOPBACK6: u64 = 1 << 56;
    let (first, last) = if is_v4 {
        (0, (wire.word(HOST) as u64) << u32::BITS | MAPPED)
    } else {
        (wire.long(HOST), wire.long(HOST + 8))
    };
    let host = (last >> u32::BITS) as u32;
    let is_ipv4 = first == 0 && last as u32 as u64 == MAPPED;
    let is_any = first == 0 && (last == 0 || is_ipv4 && host == 0);
    let is_loopback = first == 0 && last == LOOPBACK6 || is_ipv4 && host & ONE_BYTE == LOOPBACK4;
    Ok(address
        .and_if(is_ipv4, Address::IPV4)
        .and_if(is_any, Address::ANY)
        .and_if(is_any || is_loopback, Address::LOCAL))
}
/// Reads an address that a message is to go to, before its bytes need the stage.
#[unsafe(no_mangle)]
pub extern "C" fn address(caller: u32, bytes: u32) -> Answer {
    read(Caller::of(caller).worker, bytes)
        .map_err(Refusal::from)
        .into()
}

// Finding

/// What somebody looks for a port or a name for.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum Purpose {
    /// To talk to whoever takes connections or datagrams there. Others can have the port of a listener too.
    Talk,
    /// To have it alone.
    Have,
    /// To have it, or to listen there, beside others that have `SO_REUSEADDR` too and don't listen. Datagrams never listen.
    Share,
}
impl Purpose {
    /// This one for a socket with `SO_REUSEADDR`. Any other one shares with nobody.
    #[inline(always)]
    fn or_alone(self, row: &Socket) -> Purpose {
        if row.marks().get().has(Marks::REUSEADDR) {
            self
        } else {
            Purpose::Have
        }
    }
    /// Whether it is about a socket of this kind that those in `heard` find, and that is in this state.
    #[inline(always)]
    fn is_about(self, row: &Socket, heard: Marks, kind: SocketType) -> bool {
        let state = row.state().get();
        let marks = row.marks().get();
        if matches!(state, Some(SocketState::Free | SocketState::Gone))
            || !row.kind().is(kind)
            || !marks.has(heard)
        {
            return false;
        }
        let listens = state == Some(SocketState::Listening);
        let shares = marks.has(Marks::REUSEADDR);
        match self {
            Purpose::Have => true,
            // Datagrams come to whoever has the port.
            Purpose::Talk => listens || kind == SocketType::Dgram,
            Purpose::Share => listens || !shares,
        }
    }
}
/// The socket that somebody talks to with this address. A name is on the stage.
#[inline(always)]
pub fn find(worker: Owner, address: Address, bytes: u32, kind: SocketType) -> Option<SocketId> {
    if address.is_unix() {
        with_name(worker, bytes - NAME, kind, Purpose::Talk)
    } else {
        at_port(
            address.port(),
            address.heard_by(),
            kind,
            Purpose::Talk,
            None,
        )
    }
}
/// One that has this port and hears one of these families. It is another one than `own`.
#[inline(never)]
pub fn at_port(
    port: u32,
    heard: Marks,
    kind: SocketType,
    purpose: Purpose,
    own: Option<SocketId>,
) -> Option<SocketId> {
    if port == 0 {
        return None;
    }
    // As a number: of an `Option` the compiler makes a second loop, for calls that have none.
    let own = own.map_or(0, SocketId::word);
    for socket in SocketId::first(SocketId::MOST) {
        let row = socket.row();
        if row.port().is(port) && purpose.is_about(row, heard, kind) && socket.word() != own {
            return Some(socket);
        }
    }
    None
}
/// Who gets a datagram that `from` sends to this port. Of several that share it that is the one that talks to the sender, or else one
/// that talks to nobody.
#[inline(always)]
pub fn hearer(port: u32, heard: Marks, from: &Socket, is_ipv4: bool) -> Option<SocketId> {
    let mut found = None;
    for socket in SocketId::first(SocketId::MOST) {
        let row = socket.row();
        if !row.port().is(port) || !Purpose::Talk.is_about(row, heard, SocketType::Dgram) {
            continue;
        }
        let peer = row.peer_port().get();
        let marks = row.marks().get();
        let is_peer = from.port().is(peer) && marks.has(Marks::PEER_IPV4) == is_ipv4;
        if peer != 0 && is_peer || !marks.has(Marks::REUSEADDR) {
            return Some(socket);
        }
        if peer == 0 || found.is_none() {
            found = Some(socket);
        }
    }
    found
}
#[inline(never)]
fn with_name(worker: Owner, bytes: u32, kind: SocketType, purpose: Purpose) -> Option<SocketId> {
    if bytes == 0 {
        return None;
    }
    for socket in SocketId::first(SocketId::MOST) {
        let row = socket.row();
        // One that has a file is found by that.
        let may_be = row.name_length().is(bytes)
            && row.inode().is(0)
            && purpose.is_about(row, Marks::HEARS_LOCAL, kind);
        if may_be && has_name(worker, row, bytes) {
            return Some(socket);
        }
    }
    None
}
#[inline(always)]
fn has_name(worker: Owner, row: &Socket, bytes: u32) -> bool {
    let name = worker.area().stage().part(NAME, bytes);
    let own = row.name().part(0, bytes);
    for at in 0..bytes {
        if own.byte(at) != name.byte(at) {
            return false;
        }
    }
    true
}

// Giving

/// One that nobody has. 0 when all are taken.
#[inline(never)]
pub fn free_port(me: Locked, kind: SocketType) -> u32 {
    let next = Network::next_port();
    let mut port = next.get().max(FIRST_FREE_PORT);
    for _ in FIRST_FREE_PORT..=LAST_PORT {
        let found = port;
        port = if found < LAST_PORT {
            found + 1
        } else {
            FIRST_FREE_PORT
        };
        if at_port(found, Marks::HEARS_IP, kind, Purpose::Have, None).is_none() {
            me.set(next, port);
            return found;
        }
    }
    0
}
/// A socket for connections may listen at the port that it has, or gets one that is free. Since its `bind` somebody else can have
/// begun to listen there, when both have `SO_REUSEADDR`.
#[inline(always)]
pub fn have_port_to_listen(me: Locked, socket: SocketId) -> Result<(), Errno> {
    let row = socket.row();
    let port = row.port().get();
    if port == 0 {
        me.set(row.port(), free_port(me, SocketType::Stream));
        return Ok(());
    }
    let heard = row.marks().get().only(Marks::HEARS_IP);
    let purpose = Purpose::Share.or_alone(row);
    match at_port(port, heard, SocketType::Stream, purpose, Some(socket)) {
        Some(_) => Err(Errno::EADDRINUSE),
        None => Ok(()),
    }
}
/// It gets a port of its own, if it has none and is about to talk to somebody at `peer`.
#[inline(always)]
pub fn have_port(me: Locked, row: &Socket, kind: SocketType, peer: u32) {
    if peer != 0 && row.port().is(0) {
        me.set(row.port(), free_port(me, kind));
    }
}
/// The name of one that has none yet, or as much of it as there is room for.
#[inline(always)]
pub fn set_name(me: Locked, row: &Socket, name: &Bytes) {
    let kept = name.len().min(row.name().len());
    row.name().part(0, kept).take(name.part(0, kept));
    me.set(row.name_length(), kept);
}
/// Bytes of the address on the stage.
#[inline(always)]
pub fn staged(worker: Owner, from: u32, bytes: u32) -> &'static Bytes {
    worker.area().stage().part(from, bytes)
}
/// The address on the stage becomes the one of the socket. If it is a relative path, that starts at `start`.
#[unsafe(no_mangle)]
pub extern "C" fn bind(caller: u32, fd: i32, bytes: u32, start: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    if is_path(me.worker, bytes) {
        return bind_to_path(&mut outside, me, fd, start, bytes).into();
    }
    with_socket(caller, fd, |me, caller, socket| {
        let address = parse(me.worker(), bytes).unpack()?;
        let is_page = caller.process.is_page().get();
        bind_to(me, socket.row(), address, bytes, is_page).map_err(Refusal::from)
    })
    .into()
}
#[inline(always)]
fn bind_to(
    me: Locked,
    row: &Socket,
    address: Address,
    bytes: u32,
    is_page: bool,
) -> Result<(), Errno> {
    if !row.port().is(0) || !row.name_length().is(0) {
        return Err(Errno::EINVAL);
    }
    if !address.is_for(row) {
        return Err(Errno::EAFNOSUPPORT);
    }
    let kind = kind_of(row);
    if address.is_unix() {
        // `SO_REUSEADDR` is only about ports.
        if with_name(me.worker(), bytes - NAME, kind, Purpose::Have).is_some() {
            return Err(Errno::EADDRINUSE);
        }
        set_name(me, row, staged(me.worker(), NAME, bytes - NAME));
        return Ok(());
    }
    // As on Linux for a user who isn't root. The page's name server is there.
    if !is_page && address.is_local() && address.port() == DNS_PORT {
        return Err(Errno::EACCES);
    }
    let marks = row.marks().get();
    // `::` is every address of both families, or of IPv6 alone when the socket says so. Any other one leaves its family.
    let is_every = address.is_any() && !address.is_ipv4();
    let heard = marks.only(if is_every {
        Marks::HEARS_IP
    } else {
        address.heard_by()
    });
    if heard == Marks::NONE {
        return Err(Errno::EINVAL);
    }
    let purpose = Purpose::Share.or_alone(row);
    if at_port(address.port(), heard, kind, purpose, None).is_some() {
        return Err(Errno::EADDRINUSE);
    }
    if !address.is_local() {
        return Err(Errno::EADDRNOTAVAIL);
    }
    let port = match address.port() {
        0 => free_port(me, kind),
        port => port,
    };
    me.set(row.port(), port);
    let marks = marks.without(Marks::HEARS_IP).and(heard);
    me.set(row.marks(), marks.set_to(Marks::ANY, address.is_any()));
    Ok(())
}
#[inline(always)]
pub fn kind_of(row: &Socket) -> SocketType {
    if row.kind().is(SocketType::Dgram) {
        SocketType::Dgram
    } else {
        SocketType::Stream
    }
}
/// Whether the address on the stage names a file. Any other name begins with a zero.
#[inline(always)]
pub fn is_path(worker: Owner, bytes: u32) -> bool {
    let wire = worker.area().staged(0);
    (NAME + 1..=socket_wire::LONGEST_ADDRESS as u32).contains(&bytes)
        && wire.byte(0) == Domain::Unix as u8
        && wire.byte(NAME) != 0
}

// Telling

/// Puts the address of a socket onto the stage, or the one that it talks to, and answers how long it is.
#[unsafe(no_mangle)]
pub extern "C" fn name_of(caller: u32, fd: i32, of_peer: bool) -> Answer {
    with_socket(caller, fd, |me, _, socket| {
        put_name(me.worker(), socket, of_peer)
            .map(|bytes| Length(bytes.get()))
            .ok_or(Errno::ENOTCONN.into())
    })
    .into()
}
/// Nothing when it talks to nobody.
#[inline(never)]
pub fn put_name(worker: Owner, socket: SocketId, of_peer: bool) -> Option<NonZeroU32> {
    let row = socket.row();
    let state = row.state().get();
    let is_connected = state == Some(SocketState::Connected);
    let port = if of_peer { row.peer_port() } else { row.port() }.get();
    if of_peer
        && !is_connected
        && (port == 0
            || state == Some(SocketState::Connecting)
            || row.marks().get().has(Marks::FRESH))
    {
        return None;
    }
    let stage = worker.area().stage();
    if row.domain().is(Domain::Unix) {
        // A closed peer keeps its name until this socket lets go of it.
        let named = if of_peer {
            row.peer().get()
        } else {
            Some(socket)
        };
        let bytes = named.map_or(0, |named| {
            let name = named.row().name().part(0, named.row().name_length().get());
            stage.part(NAME, name.len()).take(name);
            name.len()
        });
        stage.put_byte(0, Domain::Unix as u8);
        return NonZeroU32::new(NAME + bytes);
    }
    // One that talks to another computer keeps the address of that.
    let kept = row.name().part(0, row.name_length().get());
    let marks = row.marks().get();
    let is_any =
        !of_peer && (port == 0 || !kept.is_empty() || !is_connected && marks.has(Marks::ANY));
    let is_ipv4 = marks.has(Marks::PEER_IPV4) || !of_peer && !marks.has(Marks::HEARS_IPV6);
    let bytes = put_host(worker, Form::of(row, is_ipv4), port, is_any);
    if of_peer && !kept.is_empty() {
        stage.part(HOST, kept.len()).take(kept);
    }
    NonZeroU32::new(bytes)
}
/// How an address of this computer is written.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(i32)]
pub enum Form {
    /// `127.0.0.1`
    Inet4 = 1,
    /// `::1`
    Inet6 = 2,
    /// `::ffff:127.0.0.1`, which is the first one for a socket that knows only addresses of IPv6.
    Mapped = 3,
}
impl Form {
    /// For the program that has this socket, when the address is one of IPv4 or not.
    #[inline(always)]
    pub fn of(row: &Socket, is_ipv4: bool) -> Form {
        if row.domain().is(Domain::Inet4) {
            Form::Inet4
        } else if is_ipv4 {
            Form::Mapped
        } else {
            Form::Inet6
        }
    }
}
/// Puts an address of this computer onto the stage, or the one that stands for all of its addresses, and answers how long it is.
#[inline(never)]
fn put_host(worker: Owner, form: Form, port: u32, is_any: bool) -> u32 {
    const HERE4: u32 = 1 << 24 | LOOPBACK4;
    let (domain, bytes) = match form {
        Form::Inet4 => (Domain::Inet4, INET4_BYTES),
        Form::Inet6 | Form::Mapped => (Domain::Inet6, INET6_BYTES),
    };
    let wire = worker.area().stage().part(0, bytes);
    wire.clear();
    wire.put_byte(0, domain as u8);
    wire.put_byte(1, (port >> 8) as u8);
    wire.put_byte(2, port as u8);
    if is_any {
        return bytes;
    }
    match form {
        Form::Inet4 => wire.put_word(HOST, HERE4),
        Form::Inet6 => wire.put_byte(HOST + 15, 1),
        Form::Mapped => wire.put_long(HOST + 8, (HERE4 as u64) << u32::BITS | MAPPED),
    }
    bytes
}
/// Puts the address onto the stage that this computer has for whoever sent a datagram from this port. `form` is the number that
/// came with it.
#[unsafe(no_mangle)]
pub extern "C" fn own_address(caller: u32, form: i32, port: u32) -> Answer {
    let mut forms = [Form::Inet4, Form::Inet6].into_iter();
    let form = forms.find(|known| *known as i32 == form);
    let worker = Caller::of(caller).worker;
    let form = form.unwrap_or(Form::Mapped);
    Ok(Length(put_host(worker, form, port, false))).into()
}
