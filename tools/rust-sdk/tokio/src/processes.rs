use std::io;
use tokio::process::Command;
use tokio::signal::unix::{SignalKind, signal};

async fn receives(number: i32) -> io::Result<()> {
    let mut signals = signal(SignalKind::from_raw(number))?;
    assert_eq!(unsafe { libc::raise(number) }, 0);
    signals
        .recv()
        .await
        .expect("the signal's stream never ends");
    Ok(())
}

pub async fn check() -> io::Result<()> {
    receives(libc::SIGUSR1).await?;
    receives(libc::SIGRTMIN()).await?;
    receives(libc::SIGRTMAX()).await?;
    println!("signals ok");

    let output = Command::new(std::env::current_exe()?)
        .arg("words")
        .output()
        .await?;
    assert!(output.status.success());
    print!("{}", String::from_utf8_lossy(&output.stdout));
    Ok(())
}
