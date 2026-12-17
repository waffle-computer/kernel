//! `libc-opath-parity.c`: path-only descriptors.

use crate::sys::{check, cstr, errno, error_name, flag, outcome};
use libc::{c_int, mode_t};
use std::ffi::CStr;

// The Rust libc crate names neither for Linux; musl spells both as O_PATH there.
#[cfg(target_os = "linux")]
const O_SEARCH: c_int = libc::O_PATH;
#[cfg(target_os = "linux")]
const O_EXEC: c_int = libc::O_PATH;
#[cfg(not(target_os = "linux"))]
use libc::{O_EXEC, O_SEARCH};

const FILE_MODE: mode_t = 0o644;
const SLAVE_MODE: mode_t = 0o620;
const DATA: &[u8] = b"data";

fn create_file(path: &CStr, mode: mode_t) {
    unsafe {
        let fd = libc::open(
            path.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_CLOEXEC,
            FILE_MODE as libc::c_uint,
        );
        check(fd >= 0, "create file");
        check(
            libc::write(fd, DATA.as_ptr().cast(), DATA.len()) == DATA.len() as isize,
            "write file",
        );
        check(
            libc::fchmod(fd, mode) == 0 && libc::close(fd) == 0,
            "finish file",
        );
    }
}

fn stat_of(path: &CStr) -> libc::stat {
    unsafe {
        let mut info: libc::stat = core::mem::zeroed();
        check(libc::stat(path.as_ptr(), &mut info) == 0, "stat path");
        info
    }
}

fn check_path_only(label: &str, path: &CStr, flags: c_int) {
    let by_path = stat_of(path);
    unsafe {
        let fd = libc::open(path.as_ptr(), flags | libc::O_CLOEXEC);
        check(fd >= 0, label);
        let mut by_fd: libc::stat = core::mem::zeroed();
        check(libc::fstat(fd, &mut by_fd) == 0, "fstat path-only");
        let mut byte = 0u8;
        let read_error = outcome(libc::read(fd, (&raw mut byte).cast(), 1) as i64);
        let write_error = outcome(libc::write(fd, DATA.as_ptr().cast(), 1) as i64);
        let mode_error = outcome(libc::fchmod(fd, FILE_MODE));
        let status = libc::fcntl(fd, libc::F_GETFL);
        println!(
            "{label}: same-inode={} read={read_error} write={write_error} fchmod={mode_error} getfl-path={}",
            flag(by_fd.st_ino == by_path.st_ino && by_fd.st_dev == by_path.st_dev),
            flag(status >= 0 && (status & libc::O_PATH) != 0)
        );
        check(libc::close(fd) == 0, "close path-only");
    }
}

fn check_files() {
    let file = cstr(b"opath-file\0");
    create_file(file, FILE_MODE);
    check_path_only("O_PATH file", file, libc::O_PATH);
    check_path_only("O_SEARCH file", file, O_SEARCH);
    check_path_only("O_EXEC file", file, O_EXEC);

    let unreadable = cstr(b"opath-unreadable\0");
    create_file(unreadable, 0);
    unsafe {
        let fd = libc::open(unreadable.as_ptr(), libc::O_PATH | libc::O_CLOEXEC);
        println!(
            "mode-0000 file: path-only={}",
            if fd >= 0 { "ok" } else { error_name(errno()) }
        );
        check(fd < 0 || libc::close(fd) == 0, "close mode-0000");

        let fifo = cstr(b"opath-fifo\0");
        check(libc::mkfifo(fifo.as_ptr(), FILE_MODE) == 0, "mkfifo");
        let fd = libc::open(fifo.as_ptr(), libc::O_PATH | libc::O_CLOEXEC);
        let mut info: libc::stat = core::mem::zeroed();
        check(fd >= 0 && libc::fstat(fd, &mut info) == 0, "path-only FIFO");
        println!(
            "fifo: path-only=ok fifo={}",
            flag(info.st_mode & libc::S_IFMT == libc::S_IFIFO)
        );
        check(libc::close(fd) == 0, "close FIFO");

        let dir = cstr(b"opath-dir\0");
        check(libc::mkdir(dir.as_ptr(), 0o755) == 0, "mkdir");
        create_file(cstr(b"opath-dir/inner\0"), FILE_MODE);
        let anchor = libc::open(
            dir.as_ptr(),
            libc::O_PATH | libc::O_DIRECTORY | libc::O_CLOEXEC,
        );
        check(anchor >= 0, "path-only directory");
        let inner = libc::openat(anchor, c"inner".as_ptr(), libc::O_RDONLY | libc::O_CLOEXEC);
        let mut line = [0u8; 8];
        check(
            inner >= 0
                && libc::read(inner, line.as_mut_ptr().cast(), line.len()) == DATA.len() as isize,
            "read inner",
        );
        println!(
            "directory: openat=ok content={}",
            flag(&line[..DATA.len()] == DATA)
        );
        check(
            libc::close(inner) == 0 && libc::close(anchor) == 0,
            "close directory",
        );

        check(
            libc::unlink(c"opath-dir/inner".as_ptr()) == 0 && libc::rmdir(dir.as_ptr()) == 0,
            "remove directory",
        );
        check(
            libc::unlink(fifo.as_ptr()) == 0 && libc::unlink(unreadable.as_ptr()) == 0,
            "remove nodes",
        );
        check(libc::unlink(file.as_ptr()) == 0, "remove file");
    }
}

fn count_terminals() -> usize {
    std::fs::read_dir("/dev/pts")
        .unwrap_or_else(|_| crate::sys::fail("open /dev/pts"))
        .filter_map(Result::ok)
        .filter(|entry| entry.file_name() != "ptmx")
        .count()
}

fn check_multiplexer(path: &CStr) {
    let before = count_terminals();
    unsafe {
        let fd = libc::open(path.as_ptr(), libc::O_PATH | libc::O_CLOEXEC);
        check(fd >= 0, "path-only multiplexer");
        let (mut index, mut locked): (c_int, c_int) = (-1, -1);
        let number = outcome(libc::ioctl(fd, libc::TIOCGPTN as _, &mut index));
        let lock = outcome(libc::ioctl(fd, libc::TIOCGPTLCK as _, &mut locked));
        let mode = outcome(libc::fchmod(fd, FILE_MODE));
        println!(
            "{} path-only: allocated={} TIOCGPTN={number} TIOCGPTLCK={lock} fchmod={mode}",
            path.to_str().unwrap(),
            count_terminals() as i64 - before as i64
        );
        check(libc::close(fd) == 0, "close multiplexer");
    }
}

fn check_path_mode(label: &str, path: &CStr) {
    unsafe {
        let fd = libc::open(path.as_ptr(), libc::O_PATH | libc::O_CLOEXEC);
        check(fd >= 0, label);
        println!(
            "{label} path-only: fchmod={}",
            outcome(libc::fchmod(fd, FILE_MODE))
        );
        check(libc::close(fd) == 0, "close path-only device");
    }
}

fn check_dev_relative(dev: c_int, name: &CStr, label: &str) {
    unsafe {
        let mut info: libc::stat = core::mem::zeroed();
        check(
            libc::fstatat(dev, name.as_ptr(), &mut info, 0) == 0,
            "stat through /dev",
        );
        let result = libc::fchmodat(dev, name.as_ptr(), info.st_mode & 0o7777, 0);
        let allowed = libc::geteuid() == 0 || info.st_uid == libc::geteuid();
        let follows = if allowed {
            result == 0
        } else {
            result < 0 && errno() == libc::EPERM
        };
        println!("fchmodat {label}: follows-owner-rule={}", flag(follows));
    }
}

fn check_terminals() {
    check_multiplexer(c"/dev/ptmx");
    check_multiplexer(c"/dev/pts/ptmx");
    unsafe {
        let master = libc::posix_openpt(libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC);
        check(
            master >= 0 && libc::grantpt(master) == 0 && libc::unlockpt(master) == 0,
            "allocate terminal",
        );
        let mut name = [0 as libc::c_char; 64];
        check(
            libc::ptsname_r(master, name.as_mut_ptr(), name.len()) == 0,
            "ptsname_r",
        );
        let slave_path = CStr::from_ptr(name.as_ptr());
        check_path_mode("/dev/pts/N", slave_path);
        check_path_mode("/dev/ptmx", c"/dev/ptmx");
        check_path_mode("/dev/pts/ptmx", c"/dev/pts/ptmx");

        let slave = libc::open(
            slave_path.as_ptr(),
            libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC,
        );
        check(slave >= 0, "open slave");
        println!(
            "opened slave: fchmod={}",
            outcome(libc::fchmod(slave, SLAVE_MODE))
        );

        let dev = libc::open(
            c"/dev".as_ptr(),
            libc::O_PATH | libc::O_DIRECTORY | libc::O_CLOEXEC,
        );
        check(dev >= 0, "path-only /dev");
        let relative =
            CStr::from_bytes_with_nul(&slave_path.to_bytes_with_nul()["/dev/".len()..]).unwrap();
        check_dev_relative(dev, relative, "pts/N");
        check(
            libc::close(dev) == 0 && libc::close(slave) == 0 && libc::close(master) == 0,
            "close terminal",
        );
    }
}

pub fn run() {
    check_files();
    check_terminals();
}
