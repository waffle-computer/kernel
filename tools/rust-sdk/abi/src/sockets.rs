use libc::*;

unsafe extern "C" {
    fn check_timeout(fd: c_int, sec: time_t, usec: suseconds_t) -> bool;
    fn consume(fd: c_int, bytes: *const u8, len: size_t) -> bool;
}

pub fn round_trip() {
    let mut pair = [-1; 2];
    unsafe {
        assert_eq!(
            socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pair.as_mut_ptr()),
            0
        );
        let [reader, writer] = pair;
        assert_eq!(fcntl(reader, F_GETFD), FD_CLOEXEC);
        timeout(reader);
        const DATA: &[u8; 6] = b"waffle";
        let mut bytes = *DATA;
        let mut received = [0u8; DATA.len()];
        let mut vectors = scatter(&mut bytes, 2);
        let mut msg: msghdr = core::mem::zeroed();
        msg.msg_iov = vectors.as_mut_ptr();
        msg.msg_iovlen = vectors.len() as c_int;
        assert_eq!(sendmsg(writer, &msg, MSG_NOSIGNAL), bytes.len() as ssize_t);
        let mut pieces = scatter(&mut received, 4);
        msg.msg_iov = pieces.as_mut_ptr();
        assert_eq!(recvmsg(reader, &mut msg, MSG_PEEK), bytes.len() as ssize_t);
        assert_eq!(received, bytes);
        assert!(consume(reader, bytes.as_ptr(), bytes.len()));
        peercred(reader);
        scm_rights(writer, reader);
        assert_eq!(close(writer), 0);
        assert_eq!(close(reader), 0);
    }
}

fn peercred(fd: c_int) {
    unsafe {
        let mut cred: ucred = core::mem::zeroed();
        let mut len = size_of::<ucred>() as socklen_t;
        assert_eq!(
            getsockopt(fd, SOL_SOCKET, SO_PEERCRED, (&raw mut cred).cast(), &mut len),
            0
        );
        assert_eq!(len as usize, size_of::<ucred>());
        assert_eq!(cred.pid, getpid());
        assert_eq!(cred.uid, getuid());
        assert_eq!(cred.gid, getgid());
    }
}

fn scm_rights(writer: c_int, reader: c_int) {
    unsafe {
        let mut pipe_fds = [-1; 2];
        assert_eq!(pipe(pipe_fds.as_mut_ptr()), 0);
        let [p_read, p_write] = pipe_fds;

        let mut tx_ctrl = [0u64; 4];
        let mut tag = b'X';
        let mut tx_iov = iovec {
            iov_base: (&raw mut tag).cast(),
            iov_len: 1,
        };
        let mut tx_msg: msghdr = core::mem::zeroed();
        tx_msg.msg_iov = &mut tx_iov;
        tx_msg.msg_iovlen = 1;
        tx_msg.msg_control = tx_ctrl.as_mut_ptr().cast();
        tx_msg.msg_controllen = CMSG_SPACE(size_of::<c_int>() as c_uint);
        let hdr = CMSG_FIRSTHDR(&tx_msg);
        assert!(!hdr.is_null());
        (*hdr).cmsg_level = SOL_SOCKET;
        (*hdr).cmsg_type = SCM_RIGHTS;
        (*hdr).cmsg_len = CMSG_LEN(size_of::<c_int>() as c_uint);
        core::ptr::copy_nonoverlapping(
            (&raw const p_write).cast::<u8>(),
            CMSG_DATA(hdr),
            size_of::<c_int>(),
        );
        assert_eq!(sendmsg(writer, &tx_msg, 0), 1);
        assert_eq!(close(p_write), 0);

        let mut rx_ctrl = [0u64; 4];
        let mut rx_tag = 0u8;
        let mut rx_iov = iovec {
            iov_base: (&raw mut rx_tag).cast(),
            iov_len: 1,
        };
        let mut rx_msg: msghdr = core::mem::zeroed();
        rx_msg.msg_iov = &mut rx_iov;
        rx_msg.msg_iovlen = 1;
        rx_msg.msg_control = rx_ctrl.as_mut_ptr().cast();
        rx_msg.msg_controllen = CMSG_SPACE(size_of::<c_int>() as c_uint);
        assert_eq!(recvmsg(reader, &mut rx_msg, MSG_CMSG_CLOEXEC), 1);
        assert_eq!(rx_tag, b'X');
        assert_eq!(rx_msg.msg_flags & MSG_CTRUNC, 0);
        let rx_hdr = CMSG_FIRSTHDR(&rx_msg);
        assert!(!rx_hdr.is_null());
        assert_eq!((*rx_hdr).cmsg_level, SOL_SOCKET);
        assert_eq!((*rx_hdr).cmsg_type, SCM_RIGHTS);
        assert_eq!((*rx_hdr).cmsg_len, CMSG_LEN(size_of::<c_int>() as c_uint));
        let mut rx_fd: c_int = -1;
        core::ptr::copy_nonoverlapping(
            CMSG_DATA(rx_hdr),
            (&raw mut rx_fd).cast::<u8>(),
            size_of::<c_int>(),
        );
        assert!(rx_fd >= 0);
        assert_eq!(fcntl(rx_fd, F_GETFD) & FD_CLOEXEC, FD_CLOEXEC);
        let payload = b"rust";
        assert_eq!(write(rx_fd, payload.as_ptr().cast(), payload.len()), 4);
        assert_eq!(close(rx_fd), 0);
        let mut out = [0u8; 4];
        assert_eq!(read(p_read, out.as_mut_ptr().cast(), out.len()), 4);
        assert_eq!(&out, payload);
        assert_eq!(close(p_read), 0);
    }
}

fn scatter(bytes: &mut [u8], split: usize) -> [iovec; 2] {
    let (a, b) = bytes.split_at_mut(split);
    [a, b].map(|s| iovec {
        iov_base: s.as_mut_ptr().cast(),
        iov_len: s.len(),
    })
}

fn timeout(fd: c_int) {
    let interval = timeval {
        tv_sec: 3,
        tv_usec: 1000,
    };
    let len = size_of::<timeval>() as socklen_t;
    unsafe {
        assert_eq!(
            setsockopt(
                fd,
                SOL_SOCKET,
                SO_RCVTIMEO,
                (&raw const interval).cast(),
                len
            ),
            0
        );
        assert!(check_timeout(fd, interval.tv_sec, interval.tv_usec));
    }
}
