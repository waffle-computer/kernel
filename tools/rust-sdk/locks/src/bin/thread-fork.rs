//! Forks in a thread while another one waits. The child has only the thread that called fork,
//! and forks once more.
use std::sync::mpsc;
use std::thread;

const LAST_EXIT: libc::c_int = 7;
const FAILED: libc::c_int = 1;

/// Forks, runs `child` in the new process and returns the status that it exits with.
///
/// # Safety
///
/// `child` must only do what is allowed after a fork in a program with threads.
unsafe fn exit_of(child: impl FnOnce() -> libc::c_int) -> Option<libc::c_int> {
    let mut status = 0;
    // SAFETY: the status is live, and the caller vouches for `child`.
    unsafe {
        let pid = libc::fork();
        if pid == 0 {
            libc::_exit(child());
        }
        if pid < 0 || libc::waitpid(pid, &mut status, 0) != pid {
            return None;
        }
    }
    libc::WIFEXITED(status).then(|| libc::WEXITSTATUS(status))
}

fn fork_twice() -> Option<libc::c_int> {
    // SAFETY: the children only fork, wait and exit.
    unsafe { exit_of(|| exit_of(|| LAST_EXIT).unwrap_or(FAILED)) }
}

fn main() {
    let (started, ready) = mpsc::channel();
    let (release, parked) = mpsc::channel();
    let waiting = thread::spawn(move || {
        started.send(()).unwrap();
        parked.recv().unwrap()
    });
    ready.recv().unwrap();
    let code = thread::spawn(fork_twice).join().unwrap();
    println!("the child of a thread's child exited with {code:?}");
    release.send("released").unwrap();
    println!("the waiting thread was {}", waiting.join().unwrap());
}
