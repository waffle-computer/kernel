use std::io::{self, ErrorKind};
use tokio::net::UdpSocket;

pub async fn check() -> io::Result<()> {
    let server = UdpSocket::bind("127.0.0.1:0").await?;
    let client = UdpSocket::bind("127.0.0.1:0").await?;
    let mut buffer = [0; 16];

    client.send_to(b"first", server.local_addr()?).await?;
    client.send_to(b"", server.local_addr()?).await?;
    let (count, peer) = server.recv_from(&mut buffer).await?;
    assert_eq!(
        (&buffer[..count], peer),
        (&b"first"[..], client.local_addr()?)
    );
    assert_eq!(server.recv_from(&mut buffer).await?.0, 0);

    client.connect(server.local_addr()?).await?;
    server.connect(peer).await?;
    // A datagram that is longer than the buffer loses its end.
    server.send(b"a longer datagram than the buffer").await?;
    client.readable().await?;
    assert_eq!(client.try_recv(&mut buffer)?, buffer.len());
    assert_eq!(&buffer, b"a longer datagra");
    assert_eq!(
        client.try_recv(&mut buffer).unwrap_err().kind(),
        ErrorKind::WouldBlock
    );

    drop(server);
    client.send(b"nobody").await?;
    let error = client.recv(&mut buffer).await.unwrap_err();
    assert_eq!(error.kind(), ErrorKind::ConnectionRefused);
    println!("udp ok");
    Ok(())
}
