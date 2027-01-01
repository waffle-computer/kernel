use crate::signals::hash;
use libc::*;

unsafe extern "C" {
    fn check_status(
        s: c_int,
        exited: bool,
        signaled: bool,
        stopped: bool,
        continued: bool,
        code: c_int,
        term: c_int,
        stop: c_int,
        core: bool,
    ) -> bool;
    fn check_device(device: dev_t, high: c_uint, low: c_uint) -> bool;
    fn file_type(mode: mode_t) -> mode_t;
    fn check_set(set: *mut fd_set, low: c_int, high: c_int) -> bool;
    fn check_cmsg_sizes(
        len: size_t,
        aligned: size_t,
        cmsg_len: c_uint,
        cmsg_space: c_uint,
    ) -> bool;
    fn check_cmsg_walk(
        msg: *const msghdr,
        first: *const cmsghdr,
        data: *const c_uchar,
        second: *const cmsghdr,
        third: *const cmsghdr,
    ) -> bool;
}

pub fn compare() {
    for (high, low) in [
        (0, 0),
        (1, 3),
        (0xfff, 0xff),
        (0x1000, 0x100),
        (0x89ab_cdef, 0x7654_3210),
        (u32::MAX, u32::MAX),
    ] {
        let device = makedev(high, low);
        assert!(unsafe { check_device(device, high, low) });
        assert_eq!((major(device), minor(device)), (high, low));
    }
    for s in 0..=u16::MAX as i32 {
        assert!(unsafe {
            check_status(
                s,
                WIFEXITED(s),
                WIFSIGNALED(s),
                WIFSTOPPED(s),
                WIFCONTINUED(s),
                WEXITSTATUS(s),
                WTERMSIG(s),
                WSTOPSIG(s),
                WCOREDUMP(s),
            )
        });
    }
    for kind in [
        S_IFREG, S_IFDIR, S_IFCHR, S_IFBLK, S_IFIFO, S_IFLNK, S_IFSOCK,
    ] {
        let mode = kind | S_IRWXU;
        assert_eq!(unsafe { file_type(mode) }, mode & S_IFMT);
    }
    let low = STDOUT_FILENO;
    let high = (FD_SETSIZE - 1) as c_int;
    unsafe {
        let mut set = core::mem::zeroed();
        FD_ZERO(&mut set);
        FD_SET(low, &mut set);
        FD_SET(high, &mut set);
        FD_SET(low, &mut set);
        FD_CLR(low, &mut set);
        assert!(check_set(&mut set, low, high));
        assert!(FD_ISSET(low, &set) && !FD_ISSET(high, &set));
        // The array still holds `high` behind its end.
        assert_same_set(&set, &set_of([low]));
        assert_same_set(&set_of([low, high]), &set_of([high, low]));
        assert_ne!(set_of([low]), set_of([high]));
        assert_ne!(set_of([low]), set_of([low, high]));
    }
    compare_cmsg();
}

pub fn set_of<const N: usize>(fds: [c_int; N]) -> fd_set {
    unsafe {
        let mut set = core::mem::zeroed();
        for fd in fds {
            FD_SET(fd, &mut set);
        }
        set
    }
}

pub fn assert_same_set(set: &fd_set, expected: &fd_set) {
    assert_eq!(set, expected);
    assert_eq!(hash(set), hash(expected));
}

fn compare_cmsg() {
    for len in [0usize, 1, 3, 4, 5, 8, 12, 16] {
        unsafe {
            assert!(check_cmsg_sizes(
                len,
                CMSG_ALIGN(len),
                CMSG_LEN(len as c_uint),
                CMSG_SPACE(len as c_uint),
            ));
        }
    }
    unsafe {
        let mut buf = [0u64; 8];
        let mut msg: msghdr = core::mem::zeroed();
        msg.msg_control = buf.as_mut_ptr().cast();
        msg.msg_controllen = (size_of::<cmsghdr>() - 1) as socklen_t;
        assert!(check_cmsg_walk(
            &msg,
            CMSG_FIRSTHDR(&msg),
            core::ptr::null(),
            core::ptr::null(),
            core::ptr::null(),
        ));

        let one = CMSG_SPACE(size_of::<c_int>() as c_uint);
        msg.msg_controllen = 2 * one;
        let first = CMSG_FIRSTHDR(&msg);
        assert!(!first.is_null());
        (*first).cmsg_len = CMSG_LEN(size_of::<c_int>() as c_uint);
        (*first).cmsg_level = SOL_SOCKET;
        (*first).cmsg_type = SCM_RIGHTS;
        let second = CMSG_NXTHDR(&msg, first);
        assert!(!second.is_null());
        (*second).cmsg_len = CMSG_LEN(size_of::<c_int>() as c_uint);
        (*second).cmsg_level = SOL_SOCKET;
        (*second).cmsg_type = SCM_RIGHTS;
        let third = CMSG_NXTHDR(&msg, second);
        assert!(third.is_null());
        assert!(check_cmsg_walk(&msg, first, CMSG_DATA(first), second, third));
    }
}
