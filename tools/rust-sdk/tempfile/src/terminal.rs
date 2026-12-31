use crate::system::failure;
use rustix::fs::{Mode, OFlags};
use rustix::io::{Errno, ioctl_fionread, read, write};
use rustix::pipe::{PipeFlags, pipe_with};
use rustix::pty::{OpenptFlags, grantpt, openpt, ptsname, unlockpt};
use rustix::termios::{
    OptionalActions, Winsize, isatty, tcgetattr, tcgetwinsize, tcsetattr, tcsetwinsize,
};
use std::io;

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

fn pseudoterminal() -> io::Result<()> {
    let main = openpt(OpenptFlags::RDWR | OpenptFlags::NOCTTY)?;
    grantpt(&main)?;
    unlockpt(&main)?;
    let name = ptsname(&main, Vec::new())?;
    let user = rustix::fs::open(&name, OFlags::RDWR | OFlags::NOCTTY, Mode::empty())?;
    assert!(isatty(&user));

    let size = Winsize {
        ws_row: 40,
        ws_col: 100,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    tcsetwinsize(&main, size)?;
    let seen = tcgetwinsize(&user)?;
    assert_eq!((seen.ws_row, seen.ws_col), (40, 100));

    // Cooked output turns a newline into two bytes. Raw output leaves it alone.
    let mut buffer = [0; 8];
    write(&user, b"a\n")?;
    assert_eq!(read(&main, &mut buffer)?, 3);
    assert_eq!(&buffer[..3], b"a\r\n");
    let mut settings = tcgetattr(&user)?;
    settings.make_raw();
    tcsetattr(&user, OptionalActions::Now, &settings)?;
    write(&user, b"a\n")?;
    assert_eq!(read(&main, &mut buffer)?, 2);
    assert_eq!(&buffer[..2], b"a\n");
    Ok(())
}

pub fn check() -> io::Result<()> {
    pipes()?;
    pseudoterminal()?;
    let _ = rustix::stdio::stdout();
    Ok(())
}
