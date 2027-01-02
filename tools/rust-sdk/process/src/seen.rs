//! What a process sees of itself, its parent and its children.
#![allow(dead_code)]

use std::env;
use std::ffi::CStr;
use std::io;
use std::mem::MaybeUninit;
use std::process::{self, Command};
use std::ptr;

pub const DIRECTORY: &str = "commands-child";

pub fn say(text: &str) -> io::Result<()> {
    println!("{text}");
    Ok(())
}

pub fn sigpipe() -> libc::sighandler_t {
    action(libc::SIGPIPE)
}

/// What this process does with a signal.
pub fn action(signal: libc::c_int) -> libc::sighandler_t {
    let mut action = MaybeUninit::uninit();
    // SAFETY: a successful query fills in the action and changes nothing.
    unsafe {
        assert_eq!(libc::sigaction(signal, ptr::null(), action.as_mut_ptr()), 0);
        action.assume_init().sa_sigaction
    }
}

pub fn set(name: &CStr, value: &CStr) -> io::Result<()> {
    // std's own setter waits for the lock that exec() holds.
    // SAFETY: both strings end with NUL and no other thread reads the environment.
    if unsafe { libc::setenv(name.as_ptr(), value.as_ptr(), 1) } == 0 {
        return Ok(());
    }
    Err(io::Error::last_os_error())
}

pub fn describe(error: &io::Error) -> String {
    let name = match error.raw_os_error() {
        Some(libc::ENOENT) => "ENOENT",
        Some(libc::EPERM) => "EPERM",
        Some(libc::EINVAL) => "EINVAL",
        Some(libc::EACCES) => "EACCES",
        _ => return error.to_string(),
    };
    name.to_owned()
}

/// The group to join, which the parent names last.
pub fn leader() -> Option<libc::pid_t> {
    env::args().last()?.parse().ok()
}

fn relation(id: libc::pid_t, parents: libc::pid_t) -> &'static str {
    assert!(id > 0 && parents > 0);
    if id == process::id() as libc::pid_t {
        return "own";
    }
    if id == parents {
        return "parent's";
    }
    assert_eq!(Some(id), leader());
    "joined"
}

/// This process's group, session and directory, seen from its parent.
pub fn place() -> io::Result<String> {
    // SAFETY: these calls only ask for numbers.
    let (group, session) = unsafe {
        let parent = libc::getppid();
        (
            relation(libc::getpgrp(), libc::getpgid(parent)),
            relation(libc::getsid(0), libc::getsid(parent)),
        )
    };
    let moved = env::current_dir()?.ends_with(DIRECTORY);
    Ok(format!("{group} group, {session} session, moved {moved}"))
}

pub fn this_program() -> io::Result<Command> {
    Ok(Command::new(env::current_exe()?))
}

pub fn no_children() {
    // SAFETY: a null status is allowed. No child may be waitable here.
    assert_eq!(
        unsafe { libc::waitpid(-1, ptr::null_mut(), libc::WNOHANG) },
        -1
    );
    assert_eq!(
        io::Error::last_os_error().raw_os_error(),
        Some(libc::ECHILD)
    );
}
