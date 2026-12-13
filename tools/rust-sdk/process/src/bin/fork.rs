const CHILD_EXIT: libc::c_int = 42;
const PAYLOAD: &[u8] = b"child";

fn main() {
    let mut fds = [0 as libc::c_int; 2];
    assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
    let pid = unsafe { libc::fork() };
    assert!(pid >= 0, "fork failed: errno {}", unsafe {
        *libc::__errno_location()
    });
    if pid == 0 {
        assert_eq!(unsafe { libc::close(fds[0]) }, 0);
        assert_eq!(
            unsafe { libc::write(fds[1], PAYLOAD.as_ptr().cast(), PAYLOAD.len()) },
            PAYLOAD.len() as isize,
        );
        assert_eq!(unsafe { libc::close(fds[1]) }, 0);
        unsafe { libc::_exit(CHILD_EXIT) };
    }
    assert_eq!(unsafe { libc::close(fds[1]) }, 0);
    let mut buf = [0u8; 8];
    let n = unsafe { libc::read(fds[0], buf.as_mut_ptr().cast(), buf.len()) };
    assert_eq!(n, PAYLOAD.len() as isize);
    assert_eq!(&buf[..PAYLOAD.len()], PAYLOAD);
    assert_eq!(unsafe { libc::close(fds[0]) }, 0);
    let mut status: libc::c_int = 0;
    assert_eq!(unsafe { libc::waitpid(pid, &mut status, 0) }, pid);
    assert!(libc::WIFEXITED(status));
    assert_eq!(libc::WEXITSTATUS(status), CHILD_EXIT);
    println!("fork ok");
}
