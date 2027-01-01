use nix::dir::Dir;
use nix::errno::Errno;
use nix::fcntl::{OFlag, posix_fallocate};
use nix::poll::{PollFd, PollFlags, PollTimeout, poll};
use nix::pty::{Winsize, openpty};
use nix::sys::select::FdSet;
use nix::sys::signal::{SigEvent, SigSet, SigevNotify, Signal, kill};
use nix::sys::stat::Mode;
use nix::sys::termios::{
    BaudRate, InputFlags, LocalFlags, OutputFlags, SetArg, cfgetospeed, cfsetspeed, tcgetattr,
    tcsetattr,
};
use nix::sys::uio::writev;
use nix::unistd::{User, gethostname, getpid, getuid, pipe2, read};
use std::io::IoSlice;
use std::os::fd::{AsFd, AsRawFd};

nix::ioctl_read_bad!(get_size, nix::libc::TIOCGWINSZ, Winsize);
nix::ioctl_write_ptr_bad!(set_size, nix::libc::TIOCSWINSZ, Winsize);

fn pty_size(ws_row: u16, ws_col: u16) -> Winsize {
    Winsize {
        ws_row,
        ws_col,
        ws_xpixel: 0,
        ws_ypixel: 0,
    }
}

fn pipe() -> nix::Result<()> {
    let (reader, writer) = pipe2(OFlag::O_CLOEXEC | OFlag::O_NONBLOCK)?;
    let mut bytes = [0; 4];
    assert_eq!(read(&reader, &mut bytes), Err(Errno::EAGAIN));
    let slices = [IoSlice::new(b"ni"), IoSlice::new(b"x!")];
    assert_eq!(writev(writer, &slices)?, bytes.len());
    let mut fds = [PollFd::new(reader.as_fd(), PollFlags::POLLIN)];
    assert_eq!(poll(&mut fds, PollTimeout::ZERO)?, 1);
    assert!(fds[0].revents().unwrap().contains(PollFlags::POLLIN));
    assert_eq!(read(&reader, &mut bytes)?, bytes.len());
    assert_eq!(&bytes, b"nix!");
    let mut set = FdSet::new();
    set.insert(reader.as_fd());
    set.clear();
    assert_eq!(set, FdSet::new());
    Ok(())
}

fn terminal() -> nix::Result<()> {
    let pair = openpty(None, None)?;
    let mut settings = tcgetattr(&pair.slave)?;
    cfsetspeed(&mut settings, BaudRate::B9600)?;
    settings.local_flags.toggle(LocalFlags::ECHO);
    settings.input_flags |= InputFlags::IUCLC;
    settings.output_flags |= OutputFlags::TAB3 | OutputFlags::OFILL;
    tcsetattr(&pair.slave, SetArg::TCSANOW, &settings)?;
    let active = tcgetattr(&pair.slave)?;
    assert_eq!(active.local_flags, settings.local_flags);
    assert_eq!(active.input_flags, settings.input_flags);
    assert_eq!(active.output_flags, settings.output_flags);
    assert_eq!(cfgetospeed(&active), BaudRate::B9600);
    let mut size = pty_size(40, 100);
    // SAFETY: Both calls take a pointer to a whole winsize.
    unsafe {
        set_size(pair.master.as_raw_fd(), &size)?;
        size = pty_size(0, 0);
        get_size(pair.slave.as_raw_fd(), &mut size)?;
    }
    assert_eq!((size.ws_row, size.ws_col), (40, 100));
    Ok(())
}

pub fn check() -> nix::Result<()> {
    pipe()?;
    terminal()?;
    assert!(nix::features::socket_atomic_cloexec());
    assert!(!gethostname()?.is_empty());
    assert_eq!(User::from_uid(getuid())?.unwrap().uid, getuid());
    assert_eq!(
        nix::sys::pthread::pthread_self(),
        nix::sys::pthread::pthread_self()
    );
    let missing = Dir::open("missing", OFlag::O_RDONLY, Mode::empty()).unwrap_err();
    assert_eq!(missing, Errno::ENOENT);
    let mut mask = SigSet::empty();
    for signal in Signal::iterator() {
        assert_eq!(signal.as_str().parse(), Ok(signal));
        mask.add(signal);
    }
    assert!(mask.contains(Signal::SIGPWR));
    kill(getpid(), None)?;
    let event = SigEvent::new(SigevNotify::SigevNone);
    assert_eq!(event.sigevent().sigev_notify, nix::libc::SIGEV_NONE);
    println!("nix {missing:?} {} signals", Signal::iterator().count());
    Ok(())
}

pub fn directory() -> nix::Result<()> {
    let file = nix::fcntl::open("tree/sub/file", OFlag::O_RDWR, Mode::empty())?;
    let ino = nix::sys::stat::fstat(&file)?.st_ino;
    let dir = Dir::open("tree/sub", OFlag::O_RDONLY, Mode::empty())?;
    let entries = dir.into_iter().collect::<nix::Result<Vec<_>>>()?;
    assert!(
        entries
            .iter()
            .any(|entry| entry.file_name() == c"file" && entry.ino() == ino)
    );
    match posix_fallocate(&file, 0, 32) {
        Ok(()) => println!("allocation ok"),
        Err(Errno::ENOSYS) => println!("allocation ENOSYS"),
        Err(error) => return Err(error),
    }
    Ok(())
}
