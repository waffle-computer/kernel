use std::io::{self, ErrorKind};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpSocket, TcpStream};
use tokio::time::timeout;

/// More than a socket holds, so both ends have to wait for each other.
const LARGE: usize = 1 << 20;

async fn pair() -> io::Result<(TcpStream, TcpStream)> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let (client, server) = tokio::join!(TcpStream::connect(address), listener.accept());
    let (client, (server, peer)) = (client?, server?);
    assert_eq!(client.local_addr()?, peer);
    assert_eq!(client.peer_addr()?, server.local_addr()?);
    Ok((client, server))
}

async fn large() -> io::Result<()> {
    let (mut client, mut server) = pair().await?;
    let sent: Vec<u8> = (0..LARGE).map(|byte| byte as u8).collect();
    let echo = async {
        let (mut read, mut write) = server.split();
        tokio::io::copy(&mut read, &mut write).await?;
        write.shutdown().await
    };
    let exchange = async {
        let (mut read, mut write) = client.split();
        let mut received = Vec::new();
        let send = async {
            write.write_all(&sent).await?;
            write.shutdown().await
        };
        let (count, done) = tokio::join!(read.read_to_end(&mut received), send);
        done?;
        assert_eq!(count?, LARGE);
        assert!(received == sent);
        io::Result::Ok(())
    };
    tokio::try_join!(echo, exchange)?;
    Ok(())
}

async fn states() -> io::Result<()> {
    let (mut client, mut server) = pair().await?;
    let mut byte = [0];
    assert_eq!(
        client.try_read(&mut byte).unwrap_err().kind(),
        ErrorKind::WouldBlock
    );
    assert!(
        timeout(Duration::from_millis(20), client.readable())
            .await
            .is_err()
    );
    server.write_all(b"ab").await?;
    assert_eq!(client.peek(&mut byte).await?, 1);
    client.read_exact(&mut byte).await?;
    assert_eq!(byte, *b"a");

    // Data that nobody read turns the end of a connection into a reset.
    drop(client);
    let error = server.read(&mut byte).await.unwrap_err();
    assert_eq!(error.kind(), ErrorKind::ConnectionReset);
    Ok(())
}

async fn refused() -> io::Result<()> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let taken = TcpListener::bind(address).await.unwrap_err();
    assert_eq!(taken.kind(), ErrorKind::AddrInUse);
    drop(listener);
    let error = TcpStream::connect(address).await.unwrap_err();
    assert_eq!(error.kind(), ErrorKind::ConnectionRefused);
    Ok(())
}

async fn version_6() -> io::Result<()> {
    let socket = TcpSocket::new_v6()?;
    socket.bind("[::1]:0".parse().unwrap())?;
    let listener = socket.listen(4)?;
    let address = listener.local_addr()?;
    let (client, server) = tokio::join!(TcpStream::connect(address), listener.accept());
    client?.write_all(b"six").await?;
    let mut text = String::new();
    server?.0.read_to_string(&mut text).await?;
    assert_eq!(text, "six");
    Ok(())
}

pub async fn check() -> io::Result<()> {
    large().await?;
    states().await?;
    refused().await?;
    version_6().await?;
    println!("tcp ok");
    Ok(())
}
