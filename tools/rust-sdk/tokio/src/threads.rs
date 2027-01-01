use std::io;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, lookup_host};

const CLIENTS: u32 = 16;

async fn serve(listener: TcpListener) -> io::Result<()> {
    for _ in 0..CLIENTS {
        let (mut stream, _) = listener.accept().await?;
        tokio::spawn(async move {
            let number = stream.read_u32().await?;
            stream.write_u32(number * 2).await
        });
    }
    Ok(())
}

async fn ask(port: u16, number: u32) -> io::Result<u32> {
    // The name goes through the blocking pool.
    let mut stream = TcpStream::connect(("localhost", port)).await?;
    stream.write_u32(number).await?;
    stream.read_u32().await
}

async fn exchange() -> io::Result<()> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let server = tokio::spawn(serve(listener));
    let clients: Vec<_> = (0..CLIENTS)
        .map(|number| tokio::spawn(ask(port, number)))
        .collect();
    for (number, client) in (0..).zip(clients) {
        assert_eq!(client.await??, number * 2);
    }
    server.await??;
    assert!(
        lookup_host("localhost:80")
            .await?
            .all(|address| address.ip().is_loopback())
    );

    let path = std::env::temp_dir().join(format!("tokio-{}.txt", std::process::id()));
    tokio::fs::write(&path, "file").await?;
    assert_eq!(tokio::fs::read_to_string(&path).await?, "file");
    tokio::fs::remove_file(&path).await?;

    let mut stdout = tokio::io::stdout();
    stdout.write_all(b"worker threads ok\n").await?;
    stdout.flush().await
}

pub fn check() -> io::Result<()> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    // On Linux, TOKIO_WORKER_THREADS of whoever runs the test may ask for another number.
    #[cfg(target_family = "wasm")]
    assert_eq!(
        runtime.metrics().num_workers(),
        std::thread::available_parallelism()?.get()
    );
    runtime.block_on(exchange())
}
