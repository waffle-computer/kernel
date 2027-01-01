use nix::errno::Errno;
use nix::libc::{_exit, F_TEST, F_TLOCK, F_ULOCK, lockf};
use nix::pty::{ForkptyResult, forkpty};
use nix::sys::signal::{Signal, kill};
use nix::sys::wait::{Id, WaitPidFlag, WaitStatus, waitid, waitpid};
use nix::unistd::{ForkResult, Pid, fork, pause, read, write};
use std::fs::{self, File};
use std::io::{Seek, SeekFrom};
use std::os::fd::AsRawFd;

const STATUS: i32 = 7;

/// Fork a child that runs `body` and then exits with `STATUS`.
fn start(body: impl FnOnce()) -> nix::Result<Pid> {
    // SAFETY: The command has one thread.
    match unsafe { fork() }? {
        ForkResult::Parent { child } => Ok(child),
        ForkResult::Child => {
            body();
            // SAFETY: The child leaves without running the parent's cleanup.
            unsafe { _exit(STATUS) }
        }
    }
}

fn exits() -> nix::Result<()> {
    let child = start(|| {})?;
    assert_eq!(waitpid(child, None)?, WaitStatus::Exited(child, STATUS));
    let child = start(|| {})?;
    let exited = WaitStatus::Exited(child, STATUS);
    let peek = WaitPidFlag::WEXITED | WaitPidFlag::WNOWAIT;
    assert_eq!(waitid(Id::Pid(child), peek)?, exited);
    assert_eq!(waitid(Id::Pid(child), WaitPidFlag::WEXITED)?, exited);
    let child = start(pause)?;
    kill(child, Signal::SIGTERM)?;
    let killed = WaitStatus::Signaled(child, Signal::SIGTERM, false);
    assert_eq!(waitpid(child, None)?, killed);
    Ok(())
}

/// Another process sees exactly the bytes before the file position that this one has locked.
fn record_lock() -> nix::Result<()> {
    let path = "record-lock";
    let file = File::create_new(path).unwrap();
    fs::remove_file(path).unwrap();
    // The processes share the position, so every call sets it.
    let at = |position, command, length| {
        (&file).seek(SeekFrom::Start(position)).unwrap();
        // SAFETY: lockf takes numbers.
        Errno::result(unsafe { lockf(file.as_raw_fd(), command, length) })
    };
    at(8, F_TLOCK, -4)?;
    assert_eq!(at(8, F_TEST, -4), Ok(0));
    let child = start(|| {
        assert_eq!(at(3, F_TEST, 1), Ok(0));
        assert_eq!(at(4, F_TEST, 1), Err(Errno::EACCES));
        assert_eq!(at(7, F_TEST, 1), Err(Errno::EACCES));
        assert_eq!(at(8, F_TEST, 1), Ok(0));
    })?;
    assert_eq!(waitpid(child, None)?, WaitStatus::Exited(child, STATUS));
    at(8, F_ULOCK, -4)?;
    let child = start(|| assert_eq!(at(8, F_TEST, -4), Ok(0)))?;
    assert_eq!(waitpid(child, None)?, WaitStatus::Exited(child, STATUS));
    Ok(())
}

fn terminal() -> nix::Result<()> {
    // SAFETY: The command has one thread, and the child only writes and exits.
    let (child, master) = match unsafe { forkpty(None, None) }? {
        ForkptyResult::Parent { child, master } => (child, master),
        ForkptyResult::Child => {
            let sent = write(std::io::stdout(), b"child");
            // SAFETY: As in `start`.
            unsafe { _exit(if sent == Ok(5) { STATUS } else { 1 }) }
        }
    };
    // Linux hands terminal output over in the background, so one read can bring only its start.
    let mut bytes = [0; 5];
    let mut filled = 0;
    while filled < bytes.len() {
        let count = read(&master, &mut bytes[filled..])?;
        assert_ne!(count, 0);
        filled += count;
    }
    assert_eq!(&bytes, b"child");
    assert_eq!(waitpid(child, None)?, WaitStatus::Exited(child, STATUS));
    Ok(())
}

// Waffle's private target has one thread and no pthread_kill.
#[cfg(any(not(target_family = "wasm"), target_feature = "atomics"))]
fn thread_signal() -> nix::Result<()> {
    use nix::sys::pthread::{pthread_kill, pthread_self};
    use nix::sys::signal::SigSet;
    let mask = SigSet::from(Signal::SIGUSR2);
    mask.thread_block()?;
    pthread_kill(pthread_self(), Signal::SIGUSR2)?;
    assert_eq!(mask.wait()?, Signal::SIGUSR2);
    mask.thread_unblock()
}

#[cfg(all(target_family = "wasm", not(target_feature = "atomics")))]
fn thread_signal() -> nix::Result<()> {
    Ok(())
}

pub fn check() -> nix::Result<()> {
    exits()?;
    record_lock()?;
    terminal()?;
    thread_signal()?;
    println!("nix children");
    Ok(())
}
