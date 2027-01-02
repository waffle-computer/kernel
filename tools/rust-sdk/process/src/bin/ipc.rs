use core::mem::{size_of, zeroed};
use core::ptr;
use std::ffi::CStr;

const MEMFD_DATA: &[u8] = b"rust-memfd-scm";
const PIPE_DATA: &[u8] = b"rust-pipe";
const SHM_DATA: &[u8] = b"rust-shm";

fn errno() -> libc::c_int {
    unsafe { *libc::__errno_location() }
}

fn check_peercred(fd: libc::c_int) {
    unsafe {
        let mut cred: libc::ucred = zeroed();
        let mut len = size_of::<libc::ucred>() as libc::socklen_t;
        assert_eq!(
            libc::getsockopt(
                fd,
                libc::SOL_SOCKET,
                libc::SO_PEERCRED,
                (&raw mut cred).cast(),
                &mut len,
            ),
            0,
        );
        assert_eq!(len as usize, size_of::<libc::ucred>());
        assert_eq!(cred.pid, libc::getpid());
        assert_eq!(cred.uid, libc::getuid());
        assert_eq!(cred.gid, libc::getgid());
    }
}

fn test_memfd_and_seals() -> libc::c_int {
    unsafe {
        let fd = libc::memfd_create(
            c"rust-ipc".as_ptr(),
            libc::MFD_ALLOW_SEALING | libc::MFD_CLOEXEC,
        );
        assert!(fd >= 0);
        assert_eq!(
            libc::fcntl(fd, libc::F_GETFD) & libc::FD_CLOEXEC,
            libc::FD_CLOEXEC
        );
        assert_eq!(libc::fcntl(fd, libc::F_GET_SEALS), 0);
        assert_eq!(
            libc::write(fd, MEMFD_DATA.as_ptr().cast(), MEMFD_DATA.len()),
            MEMFD_DATA.len() as libc::ssize_t,
        );
        assert_eq!(libc::fcntl(fd, libc::F_ADD_SEALS, libc::F_SEAL_SHRINK), 0);
        assert_eq!(libc::fcntl(fd, libc::F_GET_SEALS), libc::F_SEAL_SHRINK);
        assert_eq!(libc::ftruncate(fd, 4), -1);
        assert_eq!(errno(), libc::EPERM);
        fd
    }
}

fn test_shm_open() {
    let name: &CStr = c"/waffle-rust-ipc-shm";
    unsafe {
        let fd = libc::shm_open(
            name.as_ptr(),
            libc::O_CREAT | libc::O_EXCL | libc::O_RDWR,
            0o600,
        );
        assert!(fd >= 0);
        assert_eq!(
            libc::write(fd, SHM_DATA.as_ptr().cast(), SHM_DATA.len()),
            SHM_DATA.len() as libc::ssize_t,
        );
        let mut got = [0u8; SHM_DATA.len()];
        assert_eq!(
            libc::pread(fd, got.as_mut_ptr().cast(), got.len(), 0),
            SHM_DATA.len() as libc::ssize_t,
        );
        assert_eq!(&got, SHM_DATA);
        assert_eq!(libc::close(fd), 0);
        assert_eq!(libc::shm_unlink(name.as_ptr()), 0);
        assert_eq!(libc::shm_open(name.as_ptr(), libc::O_RDONLY, 0), -1);
        assert_eq!(errno(), libc::ENOENT);
    }
}

fn send_two_headers(sock: libc::c_int, fd_a: libc::c_int, fd_b: libc::c_int) {
    unsafe {
        let one = libc::CMSG_SPACE(size_of::<libc::c_int>() as libc::c_uint);
        assert_eq!(
            libc::CMSG_ALIGN(size_of::<libc::cmsghdr>()) + size_of::<libc::c_int>(),
            libc::CMSG_LEN(size_of::<libc::c_int>() as libc::c_uint) as usize,
        );
        let mut ctrl = [0u64; 8];
        let mut tag = b'R';
        let mut iov = libc::iovec {
            iov_base: (&raw mut tag).cast(),
            iov_len: 1,
        };
        let mut msg: libc::msghdr = zeroed();
        msg.msg_iov = &mut iov;
        msg.msg_iovlen = 1;
        msg.msg_control = ctrl.as_mut_ptr().cast();
        msg.msg_controllen = 2 * one;

        let first = libc::CMSG_FIRSTHDR(&msg);
        assert!(!first.is_null());
        (*first).cmsg_level = libc::SOL_SOCKET;
        (*first).cmsg_type = libc::SCM_RIGHTS;
        (*first).cmsg_len = libc::CMSG_LEN(size_of::<libc::c_int>() as libc::c_uint);
        ptr::copy_nonoverlapping(
            (&raw const fd_a).cast::<u8>(),
            libc::CMSG_DATA(first),
            size_of::<libc::c_int>(),
        );

        let second = libc::CMSG_NXTHDR(&msg, first);
        assert!(!second.is_null());
        (*second).cmsg_level = libc::SOL_SOCKET;
        (*second).cmsg_type = libc::SCM_RIGHTS;
        (*second).cmsg_len = libc::CMSG_LEN(size_of::<libc::c_int>() as libc::c_uint);
        ptr::copy_nonoverlapping(
            (&raw const fd_b).cast::<u8>(),
            libc::CMSG_DATA(second),
            size_of::<libc::c_int>(),
        );
        assert!(libc::CMSG_NXTHDR(&msg, second).is_null());
        assert_eq!(libc::sendmsg(sock, &msg, 0), 1);
    }
}

fn test_scm_rights_and_truncation(sv: [libc::c_int; 2], memfd: libc::c_int) {
    unsafe {
        let mut pfd = [-1; 2];
        assert_eq!(libc::pipe(pfd.as_mut_ptr()), 0);
        send_two_headers(sv[0], memfd, pfd[1]);
        assert_eq!(libc::close(memfd), 0);
        assert_eq!(libc::close(pfd[1]), 0);

        let mut rx_ctrl = [0u64; 8];
        let mut rx_tag = 0u8;
        let mut rx_iov = libc::iovec {
            iov_base: (&raw mut rx_tag).cast(),
            iov_len: 1,
        };
        let mut rx_msg: libc::msghdr = zeroed();
        rx_msg.msg_iov = &mut rx_iov;
        rx_msg.msg_iovlen = 1;
        rx_msg.msg_control = rx_ctrl.as_mut_ptr().cast();
        rx_msg.msg_controllen = libc::CMSG_SPACE((2 * size_of::<libc::c_int>()) as libc::c_uint);

        assert_eq!(libc::recvmsg(sv[1], &mut rx_msg, libc::MSG_CMSG_CLOEXEC), 1);
        assert_eq!(rx_tag, b'R');
        assert_eq!(rx_msg.msg_flags & libc::MSG_CTRUNC, 0);
        let hdr = libc::CMSG_FIRSTHDR(&rx_msg);
        assert!(!hdr.is_null());
        assert_eq!((*hdr).cmsg_level, libc::SOL_SOCKET);
        assert_eq!((*hdr).cmsg_type, libc::SCM_RIGHTS);
        assert_eq!(
            (*hdr).cmsg_len,
            libc::CMSG_LEN((2 * size_of::<libc::c_int>()) as libc::c_uint),
        );
        let mut got_fds = [-1 as libc::c_int; 2];
        ptr::copy_nonoverlapping(
            libc::CMSG_DATA(hdr),
            got_fds.as_mut_ptr().cast::<u8>(),
            size_of::<[libc::c_int; 2]>(),
        );
        for fd in got_fds {
            assert!(fd >= 0);
            assert_eq!(
                libc::fcntl(fd, libc::F_GETFD) & libc::FD_CLOEXEC,
                libc::FD_CLOEXEC
            );
        }

        let mut mbuf = [0u8; MEMFD_DATA.len()];
        assert_eq!(
            libc::pread(got_fds[0], mbuf.as_mut_ptr().cast(), mbuf.len(), 0),
            MEMFD_DATA.len() as libc::ssize_t,
        );
        assert_eq!(&mbuf, MEMFD_DATA);
        let final_seals = libc::F_SEAL_GROW | libc::F_SEAL_WRITE | libc::F_SEAL_SEAL;
        assert_eq!(libc::fcntl(got_fds[0], libc::F_ADD_SEALS, final_seals), 0);
        assert_eq!(
            libc::fcntl(got_fds[0], libc::F_GET_SEALS),
            libc::F_SEAL_SHRINK | final_seals,
        );
        assert_eq!(
            libc::fcntl(got_fds[0], libc::F_ADD_SEALS, libc::F_SEAL_FUTURE_WRITE),
            -1
        );
        assert_eq!(errno(), libc::EPERM);
        assert_eq!(libc::close(got_fds[0]), 0);

        assert_eq!(
            libc::write(got_fds[1], PIPE_DATA.as_ptr().cast(), PIPE_DATA.len()),
            PIPE_DATA.len() as libc::ssize_t,
        );
        assert_eq!(libc::close(got_fds[1]), 0);
        let mut pbuf = [0u8; PIPE_DATA.len()];
        assert_eq!(
            libc::read(pfd[0], pbuf.as_mut_ptr().cast(), pbuf.len()),
            PIPE_DATA.len() as libc::ssize_t,
        );
        assert_eq!(&pbuf, PIPE_DATA);
        assert_eq!(libc::read(pfd[0], pbuf.as_mut_ptr().cast(), pbuf.len()), 0);
        assert_eq!(libc::close(pfd[0]), 0);

        // MSG_CTRUNC: send 2 FDs, receive into 1-FD control buffer.
        let t1 = libc::memfd_create(c"t1".as_ptr(), 0);
        let t2 = libc::memfd_create(c"t2".as_ptr(), 0);
        assert!(t1 >= 0 && t2 >= 0);
        send_two_headers(sv[0], t1, t2);
        assert_eq!(libc::close(t1), 0);
        assert_eq!(libc::close(t2), 0);

        rx_tag = 0;
        rx_msg.msg_flags = 0;
        rx_msg.msg_controllen = libc::CMSG_SPACE(size_of::<libc::c_int>() as libc::c_uint);
        assert_eq!(libc::recvmsg(sv[1], &mut rx_msg, libc::MSG_CMSG_CLOEXEC), 1);
        assert_eq!(rx_tag, b'R');
        assert_ne!(rx_msg.msg_flags & libc::MSG_CTRUNC, 0);
        let trunc_hdr = libc::CMSG_FIRSTHDR(&rx_msg);
        assert!(!trunc_hdr.is_null());
        let mut kept: libc::c_int = -1;
        ptr::copy_nonoverlapping(
            libc::CMSG_DATA(trunc_hdr),
            (&raw mut kept).cast::<u8>(),
            size_of::<libc::c_int>(),
        );
        assert!(kept >= 0);
        assert_eq!(libc::close(kept), 0);
    }
}

fn main() {
    let memfd = test_memfd_and_seals();
    test_shm_open();
    let mut sv = [-1; 2];
    assert_eq!(
        unsafe { libc::socketpair(libc::AF_UNIX, libc::SOCK_STREAM, 0, sv.as_mut_ptr()) },
        0,
    );
    check_peercred(sv[0]);
    check_peercred(sv[1]);
    test_scm_rights_and_truncation(sv, memfd);
    assert_eq!(unsafe { libc::close(sv[0]) }, 0);
    assert_eq!(unsafe { libc::close(sv[1]) }, 0);
    println!("ipc ok");
}
