use crate::settings;
use crate::system::failure;
use rustix::fs::{Mode, OFlags};
use rustix::io::{Errno, ioctl_fionread, read, write};
use rustix::pipe::{PipeFlags, pipe_with};
use rustix::pty::{OpenptFlags, grantpt, openpt, ptsname, unlockpt};
use rustix::termios::{
    Action, OptionalActions, QueueSelector, Winsize, isatty, tcdrain, tcflow, tcflush, tcgetattr,
    tcgetpgrp, tcgetsid, tcgetwinsize, tcsendbreak, tcsetattr, tcsetwinsize,
};
use std::io;
use std::os::fd::OwnedFd;

const SIZE: Winsize = Winsize {
    ws_row: 40,
    ws_col: 100,
    ws_xpixel: 800,
    ws_ypixel: 600,
};

fn pipes() -> io::Result<()> {
    let (reader, writer) = pipe_with(PipeFlags::CLOEXEC | PipeFlags::NONBLOCK)?;
    let mut buffer = [0; 8];
    failure(read(&reader, &mut buffer), Errno::AGAIN);
    assert_eq!(write(&writer, b"four")?, 4);
    assert_eq!(ioctl_fionread(&reader)?, 4);
    assert_eq!(read(&reader, &mut buffer)?, 4);
    assert_eq!(&buffer[..4], b"four");
    assert!(!isatty(&reader));
    failure(tcgetattr(&reader), Errno::NOTTY);
    failure(tcgetwinsize(&reader), Errno::NOTTY);
    drop(writer);
    assert_eq!(read(&reader, &mut buffer)?, 0);
    Ok(())
}

fn open() -> io::Result<(OwnedFd, OwnedFd)> {
    let main = openpt(OpenptFlags::RDWR | OpenptFlags::NOCTTY)?;
    grantpt(&main)?;
    unlockpt(&main)?;
    let name = ptsname(&main, Vec::new())?;
    let user = rustix::fs::open(&name, OFlags::RDWR | OFlags::NOCTTY, Mode::empty())?;
    assert!(isatty(&user));
    Ok((main, user))
}

/// Reads until `bytes` is full. Linux hands terminal output over in the background, so one read
/// can bring only the start of it.
fn read_exact(terminal: &OwnedFd, bytes: &mut [u8]) -> io::Result<()> {
    let mut filled = 0;
    while filled < bytes.len() {
        let count = read(terminal, &mut bytes[filled..])?;
        assert_ne!(count, 0);
        filled += count;
    }
    Ok(())
}

fn size_and_output() -> io::Result<()> {
    let (main, user) = open()?;
    tcsetwinsize(&main, SIZE)?;
    assert_eq!(tcgetwinsize(&user)?, SIZE);

    // Cooked output turns a newline into two bytes. Raw output leaves it alone.
    write(&user, b"a\n")?;
    let mut cooked = [0; 3];
    read_exact(&main, &mut cooked)?;
    assert_eq!(&cooked, b"a\r\n");
    let mut settings = tcgetattr(&user)?;
    settings.make_raw();
    tcsetattr(&user, OptionalActions::Now, &settings)?;
    write(&user, b"a\n")?;
    let mut raw = [0; 2];
    read_exact(&main, &mut raw)?;
    assert_eq!(&raw, b"a\n");
    Ok(())
}

/// A new terminal belongs to no session, so it has no foreground group either.
fn no_session() -> io::Result<()> {
    let (main, user) = open()?;
    failure(tcgetpgrp(&main), Errno::OPNOTSUPP);
    failure(tcgetpgrp(&user), Errno::NOTTY);
    failure(tcgetsid(&main), Errno::NOTTY);
    failure(tcgetsid(&user), Errno::NOTTY);
    Ok(())
}

fn queues() -> io::Result<()> {
    let (main, user) = open()?;
    write(&main, b"typed\n")?;
    while ioctl_fionread(&user)? != 6 {
        std::thread::yield_now();
    }
    tcflush(&user, QueueSelector::OFlush)?;
    assert_eq!(ioctl_fionread(&user)?, 6);
    tcflush(&user, QueueSelector::IFlush)?;
    assert_eq!(ioctl_fionread(&user)?, 0);
    tcflow(&user, Action::OOff)?;
    tcflow(&user, Action::OOn)?;
    tcdrain(&user)?;
    tcsendbreak(&user)?;
    Ok(())
}

fn standard_input() -> io::Result<()> {
    let (_main, user) = open()?;
    rustix::stdio::dup2_stdin(&user)?;
    tcsetwinsize(&user, SIZE)?;
    assert_eq!(tcgetwinsize(rustix::stdio::stdin())?, SIZE);
    Ok(())
}

pub fn check() -> io::Result<()> {
    pipes()?;
    size_and_output()?;
    settings::layouts();
    settings::control_characters(&open()?.1)?;
    settings::speeds(&open()?.1)?;
    #[cfg(target_os = "waffle")]
    settings::undefined_speeds(&open()?.1)?;
    no_session()?;
    queues()?;
    standard_input()
}
