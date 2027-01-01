use crate::waiter::{Waiter, would_block};
use mio::event::{Event, Source};
use mio::net::{TcpListener, TcpStream, UdpSocket, UnixListener, UnixStream};
use mio::{Interest, Token};
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, SocketAddr};

const LISTENER: Token = Token(1);
const CLIENT: Token = Token(2);
const SERVER: Token = Token(3);
const SOCKET: &str = "mio.sock";

/// Sends bytes both ways, with the client's interest changed in between.
fn exchange<S: Source + Read + Write>(
    waiter: &mut Waiter,
    client: &mut S,
    server: &mut S,
) -> io::Result<()> {
    let mut buffer = [0; 8];
    would_block(server.read(&mut buffer));
    let registry = waiter.registry();
    registry.register(server, SERVER, Interest::READABLE)?;
    client.write_all(b"ask")?;
    waiter.wait(SERVER, Event::is_readable, "the client's bytes")?;
    assert_eq!(server.read(&mut buffer)?, 3);
    let registry = waiter.registry();
    registry.reregister(client, CLIENT, Interest::READABLE)?;
    server.write_all(b"answer")?;
    waiter.wait(CLIENT, Event::is_readable, "the server's bytes")?;
    assert_eq!(client.read(&mut buffer)?, 6);
    assert_eq!(&buffer[..6], b"answer");
    waiter.registry().deregister(client)?;
    server.write_all(b"more")?;
    waiter.expect_nothing(CLIENT, "socket bytes after deregistration")
}

fn tcp(loopback: SocketAddr) -> io::Result<()> {
    let mut waiter = Waiter::new()?;
    let mut listener = TcpListener::bind(loopback)?;
    would_block(listener.accept());
    let registry = waiter.registry();
    registry.register(&mut listener, LISTENER, Interest::READABLE)?;
    let mut client = TcpStream::connect(listener.local_addr()?)?;
    registry.register(&mut client, CLIENT, Interest::WRITABLE)?;
    waiter.wait(LISTENER, Event::is_readable, "a TCP connection")?;
    let (mut server, address) = listener.accept()?;
    // The connection may be complete already, so ask for the event again.
    let registry = waiter.registry();
    registry.reregister(&mut client, CLIENT, Interest::WRITABLE)?;
    waiter.wait(CLIENT, Event::is_writable, "the end of connect")?;
    assert!(client.take_error()?.is_none());
    assert_eq!(client.local_addr()?, address);
    exchange(&mut waiter, &mut client, &mut server)
}

fn udp(loopback: SocketAddr) -> io::Result<()> {
    let mut waiter = Waiter::new()?;
    let mut receiver = UdpSocket::bind(loopback)?;
    let sender = UdpSocket::bind(loopback)?;
    let registry = waiter.registry();
    registry.register(&mut receiver, SERVER, Interest::READABLE)?;
    sender.send_to(b"packet", receiver.local_addr()?)?;
    waiter.wait(SERVER, Event::is_readable, "a UDP packet")?;
    let mut buffer = [0; 8];
    let received = receiver.recv_from(&mut buffer)?;
    assert_eq!(received, (6, sender.local_addr()?));
    Ok(())
}

fn unix() -> io::Result<()> {
    let mut waiter = Waiter::new()?;
    let mut listener = UnixListener::bind(SOCKET)?;
    let registry = waiter.registry();
    registry.register(&mut listener, LISTENER, Interest::READABLE)?;
    let mut client = UnixStream::connect(SOCKET)?;
    registry.register(&mut client, CLIENT, Interest::WRITABLE)?;
    waiter.wait(LISTENER, Event::is_readable, "a Unix connection")?;
    let (mut server, _) = listener.accept()?;
    std::fs::remove_file(SOCKET)?;
    exchange(&mut waiter, &mut client, &mut server)
}

pub fn check() -> io::Result<()> {
    let loopback = SocketAddr::from((Ipv4Addr::LOCALHOST, 0));
    tcp(loopback)?;
    udp(loopback)?;
    unix()
}
