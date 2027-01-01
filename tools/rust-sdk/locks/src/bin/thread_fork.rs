//! Forks in a thread while another one waits. The child has only the thread that called fork.
use std::sync::mpsc;
use std::thread;

const CHILD_EXIT: libc::c_int = 7;
const FORKED_TWICE: libc::c_int = 1;

/// Waffle refuses a second fork in a child that has the copy of one thread.
fn child() -> ! {
    // SAFETY: both calls may follow a fork in a program with threads.
    unsafe {
        if cfg!(target_family = "wasm") && libc::fork() != -1 {
            libc::_exit(FORKED_TWICE);
        }
        libc::_exit(CHILD_EXIT)
    }
}

fn fork_and_wait() -> libc::c_int {
    let mut status = 0;
    // SAFETY: the child only makes the two calls above. The status is live.
    unsafe {
        let pid = libc::fork();
        assert!(pid >= 0);
        if pid == 0 {
            child();
        }
        assert_eq!(libc::waitpid(pid, &mut status, 0), pid);
    }
    assert!(libc::WIFEXITED(status));
    libc::WEXITSTATUS(status)
}

fn main() {
    let (started, ready) = mpsc::channel();
    let (release, parked) = mpsc::channel();
    let waiting = thread::spawn(move || {
        started.send(()).unwrap();
        parked.recv().unwrap()
    });
    ready.recv().unwrap();
    let code = thread::spawn(fork_and_wait).join().unwrap();
    println!("the child of a thread exited with {code}");
    release.send("released").unwrap();
    println!("the waiting thread was {}", waiting.join().unwrap());
}
