//! Terminal settings that rustix lays out itself must match what libc reads and writes.
#[cfg(not(target_os = "linux"))]
use libc::termios as Settings;
// rustix reads the longer form of the kernel on Linux.
#[cfg(target_os = "linux")]
use libc::termios2 as Settings;
use rustix::fs::{Timespec, Timestamps};
#[cfg(target_os = "waffle")]
use rustix::io::Errno;
use rustix::termios::{
    OptionalActions, SpecialCodeIndex, SpecialCodes, Termios, Winsize, tcgetattr, tcsetattr,
};
use std::io;
use std::mem::{MaybeUninit, align_of, offset_of, size_of};
use std::os::fd::{AsRawFd, OwnedFd};

const CODES: [(SpecialCodeIndex, usize); 17] = [
    (SpecialCodeIndex::VINTR, libc::VINTR),
    (SpecialCodeIndex::VQUIT, libc::VQUIT),
    (SpecialCodeIndex::VERASE, libc::VERASE),
    (SpecialCodeIndex::VKILL, libc::VKILL),
    (SpecialCodeIndex::VEOF, libc::VEOF),
    (SpecialCodeIndex::VTIME, libc::VTIME),
    (SpecialCodeIndex::VMIN, libc::VMIN),
    (SpecialCodeIndex::VSWTC, libc::VSWTC),
    (SpecialCodeIndex::VSTART, libc::VSTART),
    (SpecialCodeIndex::VSTOP, libc::VSTOP),
    (SpecialCodeIndex::VSUSP, libc::VSUSP),
    (SpecialCodeIndex::VEOL, libc::VEOL),
    (SpecialCodeIndex::VREPRINT, libc::VREPRINT),
    (SpecialCodeIndex::VDISCARD, libc::VDISCARD),
    (SpecialCodeIndex::VWERASE, libc::VWERASE),
    (SpecialCodeIndex::VLNEXT, libc::VLNEXT),
    (SpecialCodeIndex::VEOL2, libc::VEOL2),
];

macro_rules! same_layout {
    ($ours:ty, $theirs:ty, $($field:ident = $name:ident),+) => {
        assert_eq!(size_of::<$ours>(), size_of::<$theirs>(), "size of {}", stringify!($ours));
        assert_eq!(align_of::<$ours>(), align_of::<$theirs>());
        $(assert_eq!(offset_of!($ours, $field), offset_of!($theirs, $name), stringify!($field));)+
    };
}

pub fn layouts() {
    // The two speeds are private and follow the control characters.
    same_layout!(
        Termios,
        Settings,
        input_modes = c_iflag,
        output_modes = c_oflag,
        control_modes = c_cflag,
        local_modes = c_lflag,
        line_discipline = c_line,
        special_codes = c_cc
    );
    let codes = offset_of!(Settings, c_cc);
    assert_eq!(
        (codes + size_of::<SpecialCodes>()).next_multiple_of(align_of::<Settings>()),
        size_of::<Settings>() - 2 * size_of::<libc::speed_t>()
    );
    same_layout!(
        Winsize,
        libc::winsize,
        ws_row = ws_row,
        ws_col = ws_col,
        ws_xpixel = ws_xpixel,
        ws_ypixel = ws_ypixel
    );
    same_layout!(Timespec, libc::timespec, tv_sec = tv_sec, tv_nsec = tv_nsec);
    assert_eq!(size_of::<Timestamps>(), size_of::<[libc::timespec; 2]>());
}

fn checked(result: i32) -> io::Result<()> {
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn libc_read(terminal: &OwnedFd) -> io::Result<Settings> {
    let mut settings = MaybeUninit::uninit();
    let (fd, into) = (terminal.as_raw_fd(), settings.as_mut_ptr());
    // SAFETY: Both calls fill in the settings that `into` has room for.
    #[cfg(target_os = "linux")]
    checked(unsafe { libc::ioctl(fd, libc::TCGETS2, into) })?;
    #[cfg(not(target_os = "linux"))]
    checked(unsafe { libc::tcgetattr(fd, into) })?;
    // SAFETY: The call succeeded.
    Ok(unsafe { settings.assume_init() })
}

fn libc_write(terminal: &OwnedFd, settings: &Settings) -> io::Result<()> {
    let fd = terminal.as_raw_fd();
    // SAFETY: Both calls only read the settings.
    #[cfg(target_os = "linux")]
    return checked(unsafe { libc::ioctl(fd, libc::TCSETS2, settings) });
    #[cfg(not(target_os = "linux"))]
    return checked(unsafe { libc::tcsetattr(fd, libc::TCSANOW, settings) });
}

/// Reads the settings both ways and compares everything but the speeds.
fn read_both(terminal: &OwnedFd) -> io::Result<(Termios, Settings)> {
    let (ours, theirs) = (tcgetattr(terminal)?, libc_read(terminal)?);
    assert_eq!(ours.input_modes.bits(), theirs.c_iflag);
    assert_eq!(ours.output_modes.bits(), theirs.c_oflag);
    assert_eq!(ours.control_modes.bits(), theirs.c_cflag);
    assert_eq!(ours.local_modes.bits(), theirs.c_lflag);
    assert_eq!(ours.line_discipline, theirs.c_line);
    for (code, index) in CODES {
        assert_eq!(ours.special_codes[code], theirs.c_cc[index], "{code:?}");
    }
    Ok((ours, theirs))
}

pub fn control_characters(terminal: &OwnedFd) -> io::Result<()> {
    let (mut ours, _) = read_both(terminal)?;
    assert_eq!(ours.special_codes[SpecialCodeIndex::VINTR], 3);
    assert_eq!(ours.special_codes[SpecialCodeIndex::VEOF], 4);
    assert_eq!(ours.special_codes[SpecialCodeIndex::VMIN], 1);
    assert!(format!("{ours:?}").contains("line_discipline: <undef>, special_codes"));

    for (value, (code, _)) in (b'A'..).zip(CODES) {
        ours.special_codes[code] = value;
    }
    tcsetattr(terminal, OptionalActions::Now, &ours)?;
    let (_, mut theirs) = read_both(terminal)?;
    for (value, (code, index)) in (b'A'..).zip(CODES) {
        assert_eq!(theirs.c_cc[index], value, "{code:?} written by rustix");
        theirs.c_cc[index] = value.to_ascii_lowercase();
    }
    libc_write(terminal, &theirs)?;
    let (ours, _) = read_both(terminal)?;
    for (value, (code, _)) in (b'a'..).zip(CODES) {
        assert_eq!(ours.special_codes[code], value, "{code:?} written by libc");
    }
    Ok(())
}

/// Writes the settings, then reads the input and output speed and the codes libc has for them.
fn round_trip(terminal: &OwnedFd, settings: &Termios) -> io::Result<[u32; 4]> {
    tcsetattr(terminal, OptionalActions::Drain, settings)?;
    let (ours, theirs) = read_both(terminal)?;
    let output = theirs.c_cflag & libc::CBAUD;
    let input = (theirs.c_cflag & libc::CIBAUD) / (libc::CIBAUD / libc::CBAUD);
    Ok([ours.input_speed(), ours.output_speed(), input, output])
}

pub fn speeds(terminal: &OwnedFd) -> io::Result<()> {
    let mut settings = tcgetattr(terminal)?;
    assert_eq!(settings.output_speed(), 38400);
    assert_eq!(settings.input_speed(), 38400);

    settings.set_speed(9600)?;
    assert_eq!(settings.output_speed(), 9600);
    assert_eq!(settings.input_speed(), 9600);
    let [input, output, _, output_code] = round_trip(terminal, &settings)?;
    assert_eq!((input, output, output_code), (9600, 9600, libc::B9600));

    settings.set_output_speed(115_200)?;
    settings.set_input_speed(1200)?;
    assert_eq!(
        round_trip(terminal, &settings)?,
        [1200, 115_200, libc::B1200, libc::B115200]
    );

    // Input speed zero asks for the output speed.
    settings.set_input_speed(0)?;
    assert_eq!(
        round_trip(terminal, &settings)?,
        [115_200, 115_200, libc::B0, libc::B115200]
    );
    Ok(())
}

/// `CBAUDEX` alone names no speed. rustix has to refuse it, because its getters can't.
#[cfg(target_os = "waffle")]
pub fn undefined_speeds(terminal: &OwnedFd) -> io::Result<()> {
    let original = libc_read(terminal)?;
    let input = libc::CIBAUD / libc::CBAUD;
    for (mask, code) in [
        (libc::CBAUD, libc::CBAUDEX),
        (libc::CIBAUD, libc::CBAUDEX * input),
    ] {
        let mut settings = original;
        settings.c_cflag = settings.c_cflag & !mask | code;
        libc_write(terminal, &settings)?;
        assert_eq!(libc_read(terminal)?.c_cflag, settings.c_cflag);
        assert_eq!(tcgetattr(terminal).err(), Some(Errno::RANGE));
    }
    libc_write(terminal, &original)?;
    tcgetattr(terminal).map(drop).map_err(io::Error::from)
}
