//! `libc-pty-parity.c`: the multiplexer calls, the lock, the slave's metadata, the link texts
//! and openpty. Its child processes are in `pty_children.rs`.

use crate::sys::{check, errno, error_name, flag, read_link};
use libc::c_int;
use std::ffi::CStr;

pub const ROWS: u16 = 31;
pub const COLUMNS: u16 = 97;
const PTS_PREFIX: &str = "/dev/pts/";

fn open_slave(path: &CStr) -> c_int {
    unsafe {
        libc::open(
            path.as_ptr(),
            libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC,
        )
    }
}

fn lock_state(master: c_int) -> c_int {
    let mut locked: c_int = -1;
    if unsafe { libc::ioctl(master, libc::TIOCGPTLCK as _, &mut locked) } == 0 {
        locked
    } else {
        -1
    }
}

fn set_lock(master: c_int, lock: c_int) {
    check(
        unsafe { libc::ioctl(master, libc::TIOCSPTLCK as _, &lock) } == 0,
        "TIOCSPTLCK",
    );
}

fn open_error(path: &CStr) -> &'static str {
    let slave = open_slave(path);
    let error = if slave < 0 { error_name(errno()) } else { "ok" };
    check(
        slave < 0 || unsafe { libc::close(slave) } == 0,
        "close probe slave",
    );
    error
}

fn listed(index: c_int) -> bool {
    let name = index.to_string();
    std::fs::read_dir("/dev/pts")
        .unwrap_or_else(|_| crate::sys::fail("open /dev/pts"))
        .filter_map(Result::ok)
        .any(|entry| entry.file_name().to_str() == Some(name.as_str()))
}

fn check_multiplexer() {
    unsafe {
        let master = libc::posix_openpt(libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC);
        check(master >= 0, "posix_openpt");
        let name = libc::ptsname(master);
        check(!name.is_null(), "ptsname");
        let slave_path = CStr::from_ptr(name).to_owned();
        let mut index: c_int = -1;
        check(
            libc::ioctl(master, libc::TIOCGPTN as _, &mut index) == 0,
            "TIOCGPTN",
        );
        let text = slave_path.to_str().unwrap();
        println!(
            "posix_openpt: ptsname-matches-TIOCGPTN={} listed={} master-isatty={}",
            flag(text == format!("{PTS_PREFIX}{index}")),
            flag(listed(index)),
            libc::isatty(master)
        );

        let before = lock_state(master);
        let locked_open = open_error(&slave_path);
        check(
            libc::grantpt(master) == 0 && libc::unlockpt(master) == 0,
            "grantpt and unlockpt",
        );
        println!(
            "lock: before={before} locked-open={locked_open} after-unlockpt={}",
            lock_state(master)
        );
        set_lock(master, 1);
        let relocked = lock_state(master);
        let relocked_open = open_error(&slave_path);
        set_lock(master, 0);
        println!("relock: state={relocked} open={relocked_open}");

        let slave = open_slave(&slave_path);
        check(slave >= 0, "open slave");
        let mut info: libc::stat = core::mem::zeroed();
        check(libc::fstat(slave, &mut info) == 0, "fstat slave");
        let tty = libc::ttyname(slave);
        println!(
            "slave: chr={} mode={:o} group={} owner={} isatty={} ttyname={}",
            flag(info.st_mode & libc::S_IFMT == libc::S_IFCHR),
            info.st_mode & 0o7777,
            info.st_gid,
            flag(info.st_uid == libc::getuid()),
            libc::isatty(slave),
            flag(!tty.is_null() && CStr::from_ptr(tty) == slave_path.as_c_str())
        );
        let expected = Some(text.to_string());
        println!(
            "links: proc-fd={} dev-fd={}",
            flag(read_link(&format!("/proc/self/fd/{slave}")) == expected),
            flag(read_link(&format!("/dev/fd/{slave}")) == expected)
        );
        let mut short = [0 as libc::c_char; PTS_PREFIX.len()];
        let result = libc::ptsname_r(master, short.as_mut_ptr(), short.len());
        println!("ptsname_r: short-buffer={}", error_name(result));
        check(
            libc::close(slave) == 0 && libc::close(master) == 0,
            "close terminal",
        );
    }
}

fn check_std_links() {
    let link = |name: &str, fd: u8| flag(read_link(name) == Some(format!("/proc/self/fd/{fd}")));
    println!(
        "std links: stdin={} stdout={} stderr={}",
        link("/dev/stdin", 0),
        link("/dev/stdout", 1),
        link("/dev/stderr", 2)
    );
}

pub fn size() -> libc::winsize {
    libc::winsize {
        ws_row: ROWS,
        ws_col: COLUMNS,
        ws_xpixel: 0,
        ws_ypixel: 0,
    }
}

/// openpty's two ends and the name of the second.
pub fn open_terminal() -> (c_int, c_int, String) {
    let size = size();
    let (mut master, mut slave) = (-1, -1);
    let mut name = [0 as libc::c_char; 64];
    unsafe {
        let none = core::ptr::null();
        check(
            libc::openpty(&mut master, &mut slave, name.as_mut_ptr(), none, &size) == 0,
            "openpty",
        );
        let text = CStr::from_ptr(name.as_ptr()).to_str().unwrap();
        println!(
            "openpty: name-is-pts={}",
            flag(text.starts_with(PTS_PREFIX))
        );
        (master, slave, text.to_owned())
    }
}

pub fn run() {
    check_multiplexer();
    check_std_links();
    crate::pty_children::run();
}
