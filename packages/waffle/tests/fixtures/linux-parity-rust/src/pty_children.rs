//! The children of `libc-pty-parity.c`: `login_tty` after `fork`, `forkpty` and `daemon`.

use crate::pty::{COLUMNS, ROWS, open_terminal};
use crate::sys::{check, errno, fail, flag, read_link};
use libc::{STDIN_FILENO, c_int, pid_t};
use std::ffi::CStr;
use std::os::unix::process::ExitStatusExt;
use std::process::{Command, ExitStatus};
use std::ptr;

/// What `daemon` runs in. A forked child can't fork again on Waffle when the program has threads.
pub const DAEMON_CALLER: &str = "daemon-caller";

const NO_LOGIN: c_int = 2;
const NO_DAEMON: c_int = 3;

fn exit(code: c_int) -> ! {
    // SAFETY: a copy of the process ends without the exit handlers of the original.
    unsafe { libc::_exit(code) }
}

fn text(name: *const libc::c_char) -> Option<String> {
    if name.is_null() {
        return None;
    }
    // SAFETY: ttyname returns a string that stays until its next call.
    let name = unsafe { CStr::from_ptr(name) };
    Some(name.to_string_lossy().into_owned())
}

/// What a child sees on the terminal that became its controlling terminal and standard streams.
fn report_terminal(label: &str, expected: Option<&str>) -> ! {
    // SAFETY: each call gets live arguments, and winsize may be all zeros.
    unsafe {
        let mut size: libc::winsize = std::mem::zeroed();
        let name = text(libc::ttyname(STDIN_FILENO));
        let named = name.is_some_and(|name| expected.is_none_or(|expected| name == expected));
        let sized = libc::ioctl(STDIN_FILENO, libc::TIOCGWINSZ, &mut size) == 0
            && (size.ws_row, size.ws_col) == (ROWS, COLUMNS);
        let tty = libc::open(c"/dev/tty".as_ptr(), libc::O_RDWR | libc::O_CLOEXEC);
        println!(
            "{label} child: session-leader={} foreground={} ttyname={} winsize={} dev-tty={}",
            flag(libc::tcgetsid(STDIN_FILENO) == libc::getpid()),
            flag(libc::tcgetpgrp(STDIN_FILENO) == libc::getpid()),
            flag(named),
            flag(sized),
            flag(tty >= 0),
        );
    }
    exit(0)
}

/// Reads the child's line from the master or a pipe, without the terminal's CR.
fn relay_line(from: c_int) {
    let mut line = Vec::new();
    loop {
        let mut byte = 0u8;
        // SAFETY: the byte is live.
        let got = unsafe { libc::read(from, (&raw mut byte).cast(), 1) };
        if got < 0 && errno() == libc::EINTR {
            continue;
        }
        check(got == 1, "read child line");
        match byte {
            b'\n' => break,
            b'\r' => {}
            _ => line.push(byte),
        }
    }
    println!("{}", String::from_utf8_lossy(&line));
}

fn say_status(status: ExitStatus, label: &str) {
    println!(
        "{label}: exited={} code={}",
        flag(status.code().is_some()),
        status.code().unwrap_or(0)
    );
}

fn reap(child: pid_t, label: &str) {
    let mut status = 0;
    // SAFETY: the status is live.
    let reaped = unsafe { libc::waitpid(child, &mut status, 0) };
    check(reaped == child, "waitpid");
    say_status(ExitStatus::from_raw(status), label);
}

fn check_login_tty() {
    let (master, slave, name) = open_terminal();
    // SAFETY: the child only makes calls on its own descriptors and then exits.
    unsafe {
        let child = libc::fork();
        check(child >= 0, "fork");
        if child == 0 {
            libc::close(master);
            if libc::login_tty(slave) != 0 {
                exit(NO_LOGIN);
            }
            report_terminal("login_tty", Some(&name));
        }
        check(libc::close(slave) == 0, "parent close slave");
        relay_line(master);
        reap(child, "login_tty");
        check(libc::close(master) == 0, "close openpty master");
    }
}

fn check_forkpty() {
    let size = crate::pty::size();
    let mut master = -1;
    // SAFETY: null selects no name and the default settings. The child reports and exits.
    unsafe {
        let child = libc::forkpty(&mut master, ptr::null_mut(), ptr::null_mut(), &size);
        check(child >= 0, "forkpty");
        if child == 0 {
            report_terminal("forkpty", None);
        }
        relay_line(master);
        reap(child, "forkpty");
        check(libc::close(master) == 0, "close forkpty master");
    }
}

/// daemon() exits its caller with status 0 and goes on in a new process: a new session, the
/// root directory and /dev/null as its standard streams.
pub fn call_daemon() {
    let report: c_int = std::env::args().nth(2).unwrap().parse().unwrap();
    let before = std::process::id();
    // Start elsewhere, so the root directory below is daemon's doing.
    check(std::env::set_current_dir("/dev").is_ok(), "chdir /dev");
    // SAFETY: daemon takes two numbers. This process has one thread.
    if unsafe { libc::daemon(0, 0) } != 0 {
        exit(NO_DAEMON);
    }
    let pid = std::process::id();
    let root = std::env::current_dir().is_ok_and(|path| path.as_os_str() == "/");
    let null = |fd: c_int| {
        flag(read_link(&format!("/proc/self/fd/{fd}")).is_some_and(|path| path == "/dev/null"))
    };
    let line = format!(
        "daemon: new-process={} session-leader={} root={} null-stdio={}{}{}\n",
        flag(pid != before),
        // SAFETY: getsid only returns a number.
        flag(unsafe { libc::getsid(0) } == pid as pid_t),
        flag(root),
        null(0),
        null(1),
        null(2),
    );
    // SAFETY: the line is live for its whole length.
    let written = unsafe { libc::write(report, line.as_ptr().cast(), line.len()) };
    exit(flag(written != line.len() as isize));
}

fn check_daemon() {
    let mut report = [-1; 2];
    // SAFETY: the array holds both descriptors.
    check(unsafe { libc::pipe(report.as_mut_ptr()) } == 0, "pipe");
    let started = std::env::current_exe().and_then(|program| {
        Command::new(program)
            .args([DAEMON_CALLER, &report[1].to_string()])
            .spawn()
    });
    let Ok(mut caller) = started else {
        fail("start the caller of daemon")
    };
    // SAFETY: this function owns both descriptors.
    check(
        unsafe { libc::close(report[1]) } == 0,
        "close report writer",
    );
    relay_line(report[0]);
    match caller.wait() {
        Ok(status) => say_status(status, "daemon caller"),
        Err(_) => fail("wait for the caller of daemon"),
    }
    // SAFETY: as above.
    check(unsafe { libc::close(report[0]) } == 0, "close report");
}

pub fn run() {
    check_login_tty();
    check_forkpty();
    check_daemon();
}
