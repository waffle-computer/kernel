//! The names and ports of sockets. An address crosses in the form that programs give it: the domain, then the port with its high
//! byte first and the host, or a name. It lies on the stage, at its start.
use super::{Length, with_socket};
use crate::calls::Caller;
use abi::layout::{Domain, Errno, SocketState, SocketType, feature, socket_wire};
use abi::{Answer, Numbered, Refusal, Small};
use core::num::NonZeroU32;
use ground::bytes::Bytes;
use ground::ids::{SocketId, WorkerId};
use ground::lock::Locked;
use ground::packed::Packed;
use ground::tables::sockets::{Marks, Network, Socket};

/// Where the name begins, and where the host does.
pub const NAME: u32 = 1;
pub const HOST: u32 = 3;
const INET4_BYTES: u32 = socket_wire::INET4_BYTES as u32;
const INET6_BYTES: u32 = socket_wire::INET6_BYTES as u32;
/// The loopback network of IPv4 is everything that begins with this.
const LOOPBACK4: u32 = 127;
const ONE_BYTE: u32 = 0xff;
const FIRST_FREE_PORT: u32 = feature::FIRST_FREE_PORT as u32;
const LAST_PORT: u32 = feature::LAST_PORT as u32;

/// What a program's address says, in one register: the port, the domain, and whether it is this computer. The name or the host is
/// still on the stage.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub struct Address(u32);
impl Address {
    const DOMAIN: u32 = 16;
    const LOCAL: u32 = 1 << 20;
    const ANY: u32 = 1 << 21;
    #[inline(always)]
    fn new(domain: Domain, port: u32, is_local: bool, is_any: bool) -> Address {
        let local = if is_local { Address::LOCAL } else { 0 };
        let any = if is_any { Address::ANY } else { 0 };
        Address(port | (domain as u32) << Address::DOMAIN | local | any)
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
    pub fn is_unix(self) -> bool {
        self.0 >> Address::DOMAIN & 0xf == Domain::Unix as u32
    }
    /// How long the host is.
    #[inline(always)]
    pub fn host_bytes(self) -> u32 {
        if self.0 >> Address::DOMAIN & 0xf == Domain::Inet4 as u32 {
            4
        } else {
            16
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
pub fn parse(worker: WorkerId, bytes: u32) -> Packed<Result<Address, Errno>> {
    Packed::new(read(worker, bytes))
}
#[inline(always)]
fn read(worker: WorkerId, bytes: u32) -> Result<Address, Errno> {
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
        return Ok(Address::new(domain, 0, true, false));
    }
    let is_v4 = domain == Domain::Inet4;
    if bytes < if is_v4 { INET4_BYTES } else { INET6_BYTES } {
        return Err(Errno::EINVAL);
    }
    let port = (wire.byte(1) as u32) << 8 | wire.byte(2) as u32;
    if is_v4 {
        let host = wire.word(HOST);
        let is_local = host == 0 || host & ONE_BYTE == LOOPBACK4;
        return Ok(Address::new(domain, port, is_local, host == 0));
    }
    // `::1`, and an address of IPv4 in the form `::ffff:127.0.0.1`.
    const LOOPBACK6: u64 = 1 << 56;
    const MAPPED: u64 = (LOOPBACK4 as u64) << 32 | 0xffff_0000;
    const MAPPED_BITS: u64 = (ONE_BYTE as u64) << 32 | 0xffff_ffff;
    let (first, last) = (wire.long(HOST), wire.long(HOST + 8));
    let is_any = first == 0 && last == 0;
    let is_loopback = first == 0 && (last == LOOPBACK6 || last & MAPPED_BITS == MAPPED);
    Ok(Address::new(domain, port, is_any || is_loopback, is_any))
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
    /// To talk to whoever has it. A side of a connection talks to nobody else.
    Talk,
    /// To have it alone.
    Have,
    /// To have it beside connections whose sockets have `SO_REUSEADDR` too.
    Share,
}
impl Purpose {
    #[inline(always)]
    fn of_binding(row: &Socket) -> Purpose {
        if row.marks().get().has(Marks::REUSEADDR) {
            Purpose::Share
        } else {
            Purpose::Have
        }
    }
    /// Whether it is about a socket of this kind that those in `heard` find, and that is in this state.
    #[inline(always)]
    fn is_about(self, row: &Socket, heard: Marks, kind: SocketType) -> bool {
        let state = row.state().get();
        let marks = row.marks().get();
        if state == Some(SocketState::Free) || !row.kind().is(kind) || !marks.has(heard) {
            return false;
        }
        let is_side = kind == SocketType::Stream
            && matches!(
                state,
                Some(SocketState::Connected | SocketState::Connecting)
            );
        match self {
            Purpose::Have => true,
            Purpose::Talk => !is_side,
            Purpose::Share => !(is_side && marks.has(Marks::REUSEADDR)),
        }
    }
}
/// The socket that has this address. A name is on the stage.
#[inline(always)]
pub fn find(
    worker: WorkerId,
    address: Address,
    bytes: u32,
    kind: SocketType,
    purpose: Purpose,
) -> Option<SocketId> {
    if address.is_unix() {
        with_name(worker, bytes - NAME, kind, purpose)
    } else {
        at_port(address.port(), kind, purpose)
    }
}
#[inline(never)]
pub fn at_port(port: u32, kind: SocketType, purpose: Purpose) -> Option<SocketId> {
    if port == 0 {
        return None;
    }
    for socket in SocketId::first(SocketId::MOST) {
        let row = socket.row();
        if row.port().is(port) && purpose.is_about(row, Marks::HEARS_IP, kind) {
            return Some(socket);
        }
    }
    None
}
#[inline(never)]
fn with_name(worker: WorkerId, bytes: u32, kind: SocketType, purpose: Purpose) -> Option<SocketId> {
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
fn has_name(worker: WorkerId, row: &Socket, bytes: u32) -> bool {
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
        if at_port(found, kind, Purpose::Have).is_none() {
            me.set(next, port);
            return found;
        }
    }
    0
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
pub fn staged(worker: WorkerId, from: u32, bytes: u32) -> &'static Bytes {
    worker.area().stage().part(from, bytes)
}
/// The address on the stage becomes the one of the socket.
#[unsafe(no_mangle)]
pub extern "C" fn bind(caller: u32, fd: i32, bytes: u32) -> Answer {
    with_socket(caller, fd, |me, _, socket| {
        let address = parse(me.worker(), bytes).unpack()?;
        if is_path(me.worker(), address, bytes) {
            return Err(Refusal::NotHere);
        }
        bind_to(me, socket.row(), address, bytes).map_err(Refusal::from)
    })
    .into()
}
#[inline(always)]
fn bind_to(me: Locked, row: &Socket, address: Address, bytes: u32) -> Result<(), Errno> {
    if !row.port().is(0) || !row.name_length().is(0) {
        return Err(Errno::EINVAL);
    }
    if address.is_unix() != row.domain().is(Domain::Unix) {
        return Err(Errno::EAFNOSUPPORT);
    }
    let kind = kind_of(row);
    let purpose = Purpose::of_binding(row);
    if find(me.worker(), address, bytes, kind, purpose).is_some() {
        return Err(Errno::EADDRINUSE);
    }
    if address.is_unix() {
        set_name(me, row, staged(me.worker(), NAME, bytes - NAME));
        return Ok(());
    }
    if !address.is_local() {
        return Err(Errno::EADDRNOTAVAIL);
    }
    let port = match address.port() {
        0 => free_port(me, kind),
        port => port,
    };
    me.set(row.port(), port);
    if address.is_any() {
        me.set(row.marks(), row.marks().get().and(Marks::ANY));
    }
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
/// Whether it names a file. Any other name begins with a zero.
#[inline(always)]
pub fn is_path(worker: WorkerId, address: Address, bytes: u32) -> bool {
    address.is_unix() && bytes > NAME && worker.area().staged(NAME).byte(0) != 0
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
pub fn put_name(worker: WorkerId, socket: SocketId, of_peer: bool) -> Option<NonZeroU32> {
    let row = socket.row();
    let state = row.state().get();
    let is_connected = state == Some(SocketState::Connected);
    let port = if of_peer { row.peer_port() } else { row.port() }.get();
    if of_peer && !is_connected && (port == 0 || state == Some(SocketState::Connecting)) {
        return None;
    }
    let stage = worker.area().stage();
    if row.domain().is(Domain::Unix) {
        // One that is closed has taken its name with it.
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
    let is_any = !of_peer
        && (port == 0 || !kept.is_empty() || !is_connected && row.marks().get().has(Marks::ANY));
    let bytes = put_host(worker, row.domain().is(Domain::Inet4), port, is_any);
    if of_peer && !kept.is_empty() {
        stage.part(HOST, kept.len()).take(kept);
    }
    NonZeroU32::new(bytes)
}
/// Puts an address of this computer onto the stage, or the one that stands for all of its addresses, and answers how long it is.
#[inline(never)]
fn put_host(worker: WorkerId, is_v4: bool, port: u32, is_any: bool) -> u32 {
    let bytes = if is_v4 { INET4_BYTES } else { INET6_BYTES };
    let wire = worker.area().stage().part(0, bytes);
    wire.clear();
    let domain = if is_v4 { Domain::Inet4 } else { Domain::Inet6 };
    wire.put_byte(0, domain as u8);
    wire.put_byte(1, (port >> 8) as u8);
    wire.put_byte(2, port as u8);
    if is_any {
        return bytes;
    }
    if is_v4 {
        wire.put_word(HOST, 1 << 24 | LOOPBACK4);
    } else {
        const LAST_OF_HOST: u32 = HOST + 15;
        wire.put_byte(LAST_OF_HOST, 1);
    }
    bytes
}
/// Puts the address onto the stage that this computer has for a socket of `domain` with this port.
#[unsafe(no_mangle)]
pub extern "C" fn own_address(caller: u32, domain: i32, port: u32) -> Answer {
    let worker = Caller::of(caller).worker;
    Ok(Length(put_host(
        worker,
        domain == Domain::Inet4 as i32,
        port,
        false,
    )))
    .into()
}
