//! Send a line through the published pager crate and read it back from a pseudoterminal.
//! The command plays three parts: the terminal, the program that is paged, and the pager.
use pager::Pager;
use std::env;
use std::fs::File;
use std::io::{self, IsTerminal, Read};
use std::os::fd::{FromRawFd, OwnedFd};
use std::process::{Command, Stdio};
use std::ptr;

const PAGED: &str = "paged";
const PAGER: &str = "pager";
const VARIABLE: &str = "WAFFLE_PAGER";

fn main() -> io::Result<()> {
    match env::args().nth(1).as_deref() {
        None => terminal(),
        Some(PAGED) => paged(),
        Some(PAGER) => page(),
        Some(part) => panic!("unknown part {part}"),
    }
}

fn open_terminal() -> (File, OwnedFd) {
    let (mut screen, mut device) = (-1, -1);
    // SAFETY: both outputs are live, and null selects the default name, settings and size.
    unsafe {
        let null = ptr::null_mut();
        assert_eq!(
            libc::openpty(
                &mut screen,
                &mut device,
                null,
                ptr::null_mut(),
                ptr::null_mut()
            ),
            0
        );
        (File::from_raw_fd(screen), OwnedFd::from_raw_fd(device))
    }
}

fn terminal() -> io::Result<()> {
    errno::set_errno(errno::Errno(libc::EBADF));
    assert_eq!(io::Error::last_os_error().raw_os_error(), Some(libc::EBADF));
    assert_eq!(errno::errno().0, libc::EBADF);

    let (mut screen, device) = open_terminal();
    let program = env::args().next().unwrap();
    let status = Command::new(&program)
        .arg(PAGED)
        .env("PAGER", format!("{program} {PAGER}"))
        .env_remove("NOPAGER")
        .stdin(Stdio::null())
        .stdout(device)
        .status()?;
    assert!(status.success(), "{status}");
    let mut shown = Vec::new();
    while !shown.ends_with(b"\n") {
        let mut bytes = [0; 64];
        let length = screen.read(&mut bytes)?;
        assert_ne!(length, 0, "the terminal closed after {shown:?}");
        shown.extend_from_slice(&bytes[..length]);
    }
    println!("{}", String::from_utf8(shown).unwrap().trim_end());
    Ok(())
}

fn paged() -> io::Result<()> {
    assert!(io::stdout().is_terminal());
    // The crate hands these bytes to putenv as they are, so the string brings its own NUL.
    let mut pager = Pager::new().pager_envs([format!("{VARIABLE}=live\0")]);
    pager.setup();
    // Only the forked child gets here. Its parent has become the pager.
    assert!(pager.is_on() && !io::stdout().is_terminal());
    println!("one line");
    Ok(())
}

fn page() -> io::Result<()> {
    let text = io::read_to_string(io::stdin())?;
    println!("{}: {}", env::var(VARIABLE).unwrap(), text.trim_end());
    Ok(())
}
