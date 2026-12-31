use std::io;
use tokio::process::Command;
use tokio::signal::unix::{SignalKind, signal};

fn raise(number: i32) -> io::Result<()> {
    match unsafe { libc::raise(number) } {
        0 => Ok(()),
        _ => Err(io::Error::last_os_error()),
    }
}

/// Waffle's kernel accepts a handler for a real-time signal, but never sends one.
async fn real_time(name: &str, number: i32) -> io::Result<()> {
    let mut signals = signal(SignalKind::from_raw(number))?;
    match raise(number) {
        Ok(()) => {
            signals.recv().await.expect("the stream never ends");
            println!("{name} ok");
        }
        Err(error) if error.raw_os_error() == Some(libc::ENOSYS) => println!("{name}: ENOSYS"),
        Err(error) => return Err(error),
    }
    Ok(())
}

pub async fn check() -> io::Result<()> {
    let mut signals = signal(SignalKind::user_defined1())?;
    raise(libc::SIGUSR1)?;
    signals.recv().await.expect("the stream never ends");
    println!("signals ok");
    real_time("first real-time signal", libc::SIGRTMIN()).await?;
    real_time("last real-time signal", libc::SIGRTMAX()).await?;

    let output = Command::new(std::env::current_exe()?)
        .arg("words")
        .output()
        .await?;
    assert!(output.status.success());
    print!("{}", String::from_utf8_lossy(&output.stdout));
    Ok(())
}
