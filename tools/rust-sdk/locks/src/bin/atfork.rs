//! Prints the order of fork handlers in both processes. It is a command of its own because
//! only a command that forks is prepared for continuation fork.
use libc::*;
use std::sync::atomic::{AtomicU32, Ordering};

/// Each handler appends its own digit.
static ORDER: AtomicU32 = AtomicU32::new(0);

extern "C" fn handler<const DIGIT: u32>() {
    ORDER.store(
        ORDER.load(Ordering::Relaxed) * 10 + DIGIT,
        Ordering::Relaxed,
    );
}

fn main() {
    let mut fds = [-1; 2];
    let mut child = [0u8; 4];
    let mut status = 0;
    unsafe {
        assert_eq!(
            pthread_atfork(Some(handler::<1>), Some(handler::<3>), Some(handler::<5>)),
            0
        );
        assert_eq!(pthread_atfork(None, None, None), 0);
        assert_eq!(
            pthread_atfork(Some(handler::<2>), Some(handler::<4>), Some(handler::<6>)),
            0
        );
        assert_eq!(pipe(fds.as_mut_ptr()), 0);
        let pid = fork();
        assert!(pid >= 0);
        if pid == 0 {
            let order = ORDER.load(Ordering::Relaxed).to_ne_bytes();
            let written = write(fds[1], order.as_ptr().cast(), order.len());
            _exit(c_int::from(written != order.len() as ssize_t));
        }
        assert_eq!(close(fds[1]), 0);
        assert_eq!(
            read(fds[0], child.as_mut_ptr().cast(), child.len()),
            child.len() as ssize_t
        );
        assert_eq!(close(fds[0]), 0);
        assert_eq!(waitpid(pid, &mut status, 0), pid);
    }
    assert!(WIFEXITED(status) && WEXITSTATUS(status) == 0);
    println!(
        "fork handlers in the parent: {}",
        ORDER.load(Ordering::Relaxed)
    );
    println!("fork handlers in the child: {}", u32::from_ne_bytes(child));
}
