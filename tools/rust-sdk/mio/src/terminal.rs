use crate::waiter::Waiter;
use mio::event::Event;
use mio::unix::SourceFd;
use mio::{Interest, Token};
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::ptr::null_mut;

const KEYS: Token = Token(1);

fn done(result: libc::c_int) -> io::Result<()> {
    if result == 0 {
        return Ok(());
    }
    Err(io::Error::last_os_error())
}

/// The main side of a pseudoterminal and its raw user side.
fn open() -> io::Result<(File, File)> {
    let (mut main, mut user) = (-1, -1);
    // SAFETY: both descriptors are writable, and each other argument may be null.
    done(unsafe { libc::openpty(&mut main, &mut user, null_mut(), null_mut(), null_mut()) })?;
    // SAFETY: `openpty` succeeded, so nothing else owns the two descriptors.
    let (main, user) = unsafe { (File::from_raw_fd(main), File::from_raw_fd(user)) };
    // SAFETY: a zeroed `termios` is valid, and `tcgetattr` fills it before its use.
    let mut settings: libc::termios = unsafe { std::mem::zeroed() };
    // SAFETY: `user` is open and `settings` outlives the calls.
    unsafe {
        done(libc::tcgetattr(user.as_raw_fd(), &mut settings))?;
        libc::cfmakeraw(&mut settings);
        done(libc::tcsetattr(user.as_raw_fd(), libc::TCSANOW, &settings))?;
    }
    Ok((main, user))
}

/// Types each key only after the one before it was reported and read.
pub fn check() -> io::Result<()> {
    let (mut main, mut user) = open()?;
    let mut waiter = Waiter::new()?;
    let fd = user.as_raw_fd();
    let registry = waiter.registry();
    registry.register(&mut SourceFd(&fd), KEYS, Interest::READABLE)?;
    let mut buffer = [0; 8];
    for key in ["a", "b", "c"] {
        main.write_all(key.as_bytes())?;
        waiter.wait(KEYS, Event::is_readable, &format!("terminal key {key}"))?;
        assert_eq!(user.read(&mut buffer)?, 1);
        assert_eq!(&buffer[..1], key.as_bytes());
    }
    waiter.registry().deregister(&mut SourceFd(&fd))?;
    main.write_all(b"d")?;
    waiter.expect_nothing(KEYS, "a key after deregistration")
}
