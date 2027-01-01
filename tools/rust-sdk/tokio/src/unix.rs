use std::io;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixDatagram, UnixListener, UnixStream};

async fn streams(path: &str) -> io::Result<()> {
    let listener = UnixListener::bind(path)?;
    let (client, server) = tokio::join!(UnixStream::connect(path), listener.accept());
    let (mut client, (mut server, _)) = (client?, server?);
    assert_eq!(client.peer_addr()?.as_pathname(), Some(path.as_ref()));
    let peer = server.peer_cred()?;
    assert_eq!(peer.pid(), Some(std::process::id() as i32));
    assert_eq!((peer.uid(), peer.gid()), unsafe {
        (libc::geteuid(), libc::getegid())
    });

    client.write_all(b"named").await?;
    client.shutdown().await?;
    let mut text = String::new();
    server.read_to_string(&mut text).await?;
    assert_eq!(text, "named");
    std::fs::remove_file(path)?;

    let (mut left, mut right) = UnixStream::pair()?;
    left.write_all(b"pair").await?;
    let mut bytes = [0; 4];
    right.read_exact(&mut bytes).await?;
    assert_eq!(&bytes, b"pair");
    Ok(())
}

async fn datagrams(client: UnixDatagram, path: &str) -> io::Result<()> {
    let server = UnixDatagram::bind(path)?;
    client.send_to(b"named", path).await?;
    let mut buffer = [0; 16];
    let (count, peer) = server.recv_from(&mut buffer).await?;
    assert_eq!(&buffer[..count], b"named");
    assert!(peer.is_unnamed());
    std::fs::remove_file(path)?;

    let (left, right) = UnixDatagram::pair()?;
    left.send(b"one").await?;
    left.send(b"two").await?;
    assert_eq!(right.recv(&mut buffer).await?, 3);
    assert_eq!(&buffer[..3], b"one");
    Ok(())
}

pub async fn check() -> io::Result<()> {
    let path = std::env::temp_dir().join(format!("tokio-{}.sock", std::process::id()));
    let path = path.to_str().unwrap();
    streams(path).await?;
    println!("unix streams ok");
    match UnixDatagram::unbound() {
        Ok(client) => {
            datagrams(client, path).await?;
            println!("unix datagrams ok");
        }
        Err(error) if error.raw_os_error() == Some(libc::ENOTSUP) => {
            println!("unix datagrams: ENOTSUP");
        }
        Err(error) => return Err(error),
    }
    Ok(())
}
