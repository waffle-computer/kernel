use std::io;
use tokio::process::Command;
use tokio::signal::unix::{SignalKind, signal};

pub async fn check() -> io::Result<()> {
    let mut signals = signal(SignalKind::user_defined1())?;
    assert_eq!(unsafe { libc::raise(libc::SIGUSR1) }, 0);
    signals
        .recv()
        .await
        .expect("the signal's stream never ends");
    println!("signal ok");

    let output = Command::new(std::env::current_exe()?)
        .arg("words")
        .output()
        .await?;
    assert!(output.status.success());
    print!("{}", String::from_utf8_lossy(&output.stdout));
    Ok(())
}
