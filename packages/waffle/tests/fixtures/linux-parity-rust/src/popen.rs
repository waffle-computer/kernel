//! `libc-popen.c`: popen and pclose. On Waffle this program is also installed as /bin/sh, where
//! `sh -c COMMAND` runs the three commands the parent uses (echo, cat and exit).

use crate::sys::{check, flag};
use libc::{FD_CLOEXEC, FILE, STDIN_FILENO, c_int};
use std::ffi::{CStr, CString};

const LINE_SIZE: usize = 64;
const NOT_FOUND: i32 = 127;

/// Runs `sh -c command` and returns its exit code.
pub fn shell(command: &str) -> i32 {
    if let Some(text) = command.strip_prefix("echo ") {
        println!("{text}");
        return 0;
    }
    if command == "cat" {
        let copied = std::io::copy(&mut std::io::stdin().lock(), &mut std::io::stdout().lock());
        return flag(copied.is_err());
    }
    command
        .strip_prefix("exit ")
        .and_then(|code| code.parse().ok())
        .unwrap_or(NOT_FOUND)
}

fn open_command(command: &CStr, mode: &CStr) -> *mut FILE {
    let stream = unsafe { libc::popen(command.as_ptr(), mode.as_ptr()) };
    check(!stream.is_null(), "popen");
    stream
}

fn read_line(stream: *mut FILE) -> Option<String> {
    let mut line = [0; LINE_SIZE];
    let read = unsafe { libc::fgets(line.as_mut_ptr(), LINE_SIZE as c_int, stream) };
    if read.is_null() {
        return None;
    }
    let text = unsafe { CStr::from_ptr(line.as_ptr()) };
    Some(text.to_string_lossy().into_owned())
}

fn write_line(stream: *mut FILE, line: &str) {
    let line = CString::new(line).unwrap();
    check(
        unsafe { libc::fputs(line.as_ptr(), stream) } >= 0,
        "write to the child",
    );
}

fn close(stream: *mut FILE) -> c_int {
    unsafe { libc::pclose(stream) }
}

fn read_mode() {
    let stream = open_command(c"echo hello", c"r");
    print!("popen: {}", read_line(stream).unwrap_or_default());
    println!("pclose: {}", close(stream));
}

fn write_mode() {
    let stream = open_command(c"cat", c"w");
    write_line(stream, "write: to the child\n");
    println!("write pclose: {}", close(stream));
}

fn exit_status() {
    let status = close(open_command(c"exit 3", c"r"));
    println!(
        "status: exited {} code {}",
        flag(libc::WIFEXITED(status)),
        libc::WEXITSTATUS(status)
    );
}

// Reads the stream to its end, so the child never writes to a closed pipe.
fn drain(stream: *mut FILE) -> usize {
    std::iter::from_fn(|| read_line(stream)).count()
}

fn close_on_exec_flag(stream: *mut FILE) -> c_int {
    unsafe { libc::fcntl(libc::fileno(stream), libc::F_GETFD) & FD_CLOEXEC }
}

fn close_on_exec() {
    let plain = open_command(c"echo plain", c"r");
    let marked = open_command(c"echo marked", c"re");
    println!(
        "cloexec r: {} re: {}",
        close_on_exec_flag(plain),
        close_on_exec_flag(marked)
    );
    println!("cloexec lines: {} {}", drain(plain), drain(marked));
    println!("cloexec pclose: {} {}", close(plain), close(marked));
}

// The second cat must not inherit the first stream's write end: if it did, the first cat would
// never see end of input and closing the first stream would wait for ever.
fn concurrent() {
    let first = open_command(c"cat", c"w");
    let second = open_command(c"cat", c"w");
    write_line(first, "first\n");
    let first_status = close(first);
    write_line(second, "second\n");
    let second_status = close(second);
    println!("concurrent: {first_status} {second_status}");
}

// With stdin closed, the pipe's read end is fd 0, so the child's dup2 names fd 0 as both source
// and target. It must still clear close-on-exec, or cat starts without stdin and prints nothing.
fn closed_stdin() {
    let saved = unsafe { libc::dup(STDIN_FILENO) };
    let mut probe = [0; 2];
    unsafe {
        libc::close(STDIN_FILENO);
        check(libc::pipe(probe.as_mut_ptr()) == 0, "pipe");
        println!("stdin reuse: {}", flag(probe[0] == STDIN_FILENO));
        libc::close(probe[0]);
        libc::close(probe[1]);
    }
    let stream = open_command(c"cat", c"w");
    write_line(stream, "stdin: read through fd 0\n");
    println!("stdin pclose: {}", close(stream));
    if saved < 0 {
        return;
    }
    unsafe {
        libc::dup2(saved, STDIN_FILENO);
        libc::close(saved);
    }
}

pub fn run() {
    read_mode();
    write_mode();
    exit_status();
    close_on_exec();
    concurrent();
    closed_stdin();
}
