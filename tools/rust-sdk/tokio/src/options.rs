use socket2::{SockRef, TcpKeepalive};
use std::io;
use std::time::Duration;
use tokio::net::{TcpListener, TcpSocket, TcpStream, UdpSocket};

/// What the system says to a setting: nothing, that it doesn't know it, or anything else.
fn report(name: &str, result: io::Result<()>) {
    match result {
        Ok(()) => println!("{name}: set"),
        Err(error) if error.raw_os_error() == Some(libc::ENOPROTOOPT) => {
            println!("{name}: ENOPROTOOPT")
        }
        Err(error) => println!("{name}: {error:?}"),
    }
}

fn known(stream: &TcpStream) -> io::Result<()> {
    assert!(!stream.nodelay()?);
    stream.set_nodelay(true)?;
    assert!(stream.nodelay()?);

    let socket = SockRef::from(stream);
    assert!(!socket.keepalive()?);
    socket.set_keepalive(true)?;
    assert!(socket.keepalive()?);
    assert_eq!(socket.linger()?, None);
    socket.set_linger(Some(Duration::from_secs(3)))?;
    assert_eq!(socket.linger()?, Some(Duration::from_secs(3)));
    assert_eq!(socket.r#type()?, socket2::Type::STREAM);
    assert_eq!(socket.domain()?, socket2::Domain::IPV4);
    assert_eq!(socket.protocol()?, Some(socket2::Protocol::TCP));
    assert!(socket.nonblocking()?);
    assert!(socket.recv_buffer_size()? > 0 && socket.send_buffer_size()? > 0);
    assert!(socket.take_error()?.is_none());
    Ok(())
}

pub async fn check() -> io::Result<()> {
    let socket = TcpSocket::new_v4()?;
    assert!(!socket.reuseaddr()?);
    socket.set_reuseaddr(true)?;
    assert!(socket.reuseaddr()?);
    socket.set_send_buffer_size(65_536)?;
    socket.set_recv_buffer_size(65_536)?;
    report("reuse port", socket.set_reuseport(true));
    socket.bind("127.0.0.1:0".parse().unwrap())?;
    let listener: TcpListener = socket.listen(16)?;
    assert!(SockRef::from(&listener).is_listener()?);

    let (stream, _) = tokio::join!(
        TcpStream::connect(listener.local_addr()?),
        listener.accept()
    );
    let stream = stream?;
    known(&stream)?;
    let times = TcpKeepalive::new().with_time(Duration::from_secs(60));
    report(
        "keepalive time",
        SockRef::from(&stream).set_tcp_keepalive(&times),
    );
    let interval = TcpKeepalive::new().with_interval(Duration::from_secs(10));
    report(
        "keepalive interval",
        SockRef::from(&stream).set_tcp_keepalive(&interval),
    );
    let retries = TcpKeepalive::new().with_retries(4);
    report(
        "keepalive retries",
        SockRef::from(&stream).set_tcp_keepalive(&retries),
    );
    report("time to live", stream.set_ttl(50));
    report("type of service", SockRef::from(&stream).set_tos_v4(0x10));

    let udp = UdpSocket::bind("127.0.0.1:0").await?;
    udp.set_broadcast(true)?;
    assert!(udp.broadcast()?);
    report("multicast loop", udp.set_multicast_loop_v4(false));
    report(
        "multicast group",
        udp.join_multicast_v4([224, 0, 0, 251].into(), [127, 0, 0, 1].into()),
    );
    println!("options ok");
    Ok(())
}
