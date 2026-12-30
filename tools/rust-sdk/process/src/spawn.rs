use super::{COMMAND, no_children};
use libc::*;
use std::ffi::CString;
use std::fs::{self, File};
use std::io;
use std::os::fd::AsRawFd;
use std::ptr;

const LEFT: c_int = 10;
const RIGHT: c_int = LEFT + 1;
const TEMP: c_int = RIGHT + 1;
const HIGH: c_int = TEMP + 1;
const INHERIT: c_int = 0;

pub fn child() {
    let flag: c_int = std::env::args().nth(2).unwrap().parse().unwrap();
    unsafe {
        for (fd, expected) in [(LEFT, b'R'), (RIGHT, b'L')] {
            let mut byte = 0u8;
            assert_eq!(read(fd, (&raw mut byte).cast(), 1), 1);
            assert_eq!(byte, expected);
        }
        for fd in [TEMP, HIGH] {
            assert_eq!(fcntl(fd, F_GETFD), -1);
            assert_eq!(*__errno_location(), EBADF);
        }
        let mut mask = std::mem::zeroed();
        assert_eq!(sigprocmask(SIG_SETMASK, ptr::null(), &mut mask), 0);
        assert_eq!(sigismember(&mask, SIGUSR1), 1);
        assert_eq!(sigismember(&mask, SIGUSR2), 0);
        let pid = getpid();
        let parent = getppid();
        assert!(pid > 0 && parent > 0);
        let session = getsid(parent);
        let group = getpgid(parent);
        assert!(session > 0 && group > 0);
        assert_ne!(pid, session);
        assert_ne!(pid, group);
        let (expected_sid, expected_pgid) = match flag {
            INHERIT => (session, group),
            POSIX_SPAWN_SETPGROUP => (session, pid),
            POSIX_SPAWN_SETSID => (pid, pid),
            _ => panic!("unexpected spawn flag {flag}"),
        };
        assert_eq!(getsid(0), expected_sid);
        assert_eq!(getpgid(0), expected_pgid);
        assert_eq!(getpgrp(), expected_pgid);
    }
}

fn swap(actions: &mut posix_spawn_file_actions_t, left: c_int, right: c_int) {
    unsafe {
        for (from, to) in [
            (left, LEFT),
            (right, RIGHT),
            (LEFT, TEMP),
            (RIGHT, HIGH),
            (RIGHT, LEFT),
            (TEMP, RIGHT),
        ] {
            assert_eq!(posix_spawn_file_actions_adddup2(actions, from, to), 0);
        }
        assert_eq!(posix_spawn_file_actions_addclosefrom_np(actions, TEMP), 0);
    }
}

pub fn check() -> io::Result<()> {
    fs::write("left", b"L")?;
    fs::write("right", b"R")?;
    for flag in [INHERIT, POSIX_SPAWN_SETPGROUP, POSIX_SPAWN_SETSID] {
        spawn_and_wait(flag)?;
    }
    Ok(())
}

fn spawn_and_wait(flag: c_int) -> io::Result<()> {
    let left = File::open("left")?;
    let right = File::open("right")?;
    let path = CString::new(COMMAND).unwrap();
    let mode = CString::new(flag.to_string()).unwrap();
    let argv = [
        path.as_ptr().cast_mut(),
        c"spawn-child".as_ptr().cast_mut(),
        mode.as_ptr().cast_mut(),
        ptr::null_mut(),
    ];
    let envp = [ptr::null_mut()];
    unsafe {
        let mut actions = std::mem::zeroed();
        let mut attr = std::mem::zeroed();
        assert_eq!(posix_spawn_file_actions_init(&mut actions), 0);
        assert_eq!(posix_spawnattr_init(&mut attr), 0);
        swap(&mut actions, left.as_raw_fd(), right.as_raw_fd());
        let mut mask = std::mem::zeroed();
        assert_eq!(sigemptyset(&mut mask), 0);
        assert_eq!(sigaddset(&mut mask, SIGUSR1), 0);
        assert_eq!(posix_spawnattr_setsigmask(&mut attr, &mask), 0);
        assert_eq!(posix_spawnattr_setpgroup(&mut attr, 0), 0);
        let flags = (flag | POSIX_SPAWN_SETSIGMASK) as c_short;
        assert_eq!(posix_spawnattr_setflags(&mut attr, flags), 0);
        let mut pid = 0;
        assert_eq!(
            posix_spawn(
                &mut pid,
                path.as_ptr(),
                &actions,
                &attr,
                argv.as_ptr(),
                envp.as_ptr(),
            ),
            0
        );
        assert_eq!(posix_spawnattr_destroy(&mut attr), 0);
        assert_eq!(posix_spawn_file_actions_destroy(&mut actions), 0);
        assert!(pid > 0);
        let mut status = 0;
        assert_eq!(waitpid(pid, &mut status, 0), pid);
        assert!(WIFEXITED(status));
        assert_eq!(WEXITSTATUS(status), EXIT_SUCCESS);
        assert_eq!(waitpid(pid, &mut status, WNOHANG), -1);
        assert_eq!(*__errno_location(), ECHILD);
        no_children();
    }
    Ok(())
}
