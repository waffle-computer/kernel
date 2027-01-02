use core::ffi::CStr;
use core::ptr;
use libc::*;

unsafe extern "C" {
    fn check_clocks(
        boottime: clockid_t,
        realtime_alarm: clockid_t,
        boottime_alarm: clockid_t,
    ) -> bool;
    fn check_fd(fd: c_int, flags: c_int) -> bool;
}

pub fn round_trip() {
    clocks();
    sealed_memfd();
    eventfd_and_epoll();
    timerfd_round_trip();
    signalfd_round_trip();
    inotify_round_trip();
    pollrdhup_round_trip();
}

fn clocks() {
    unsafe {
        assert!(check_clocks(
            CLOCK_BOOTTIME,
            CLOCK_REALTIME_ALARM,
            CLOCK_BOOTTIME_ALARM
        ));
        let mut ts: timespec = core::mem::zeroed();
        assert_eq!(clock_gettime(CLOCK_BOOTTIME, &mut ts), 0);
        let mut res: timespec = core::mem::zeroed();
        assert_eq!(clock_getres(CLOCK_BOOTTIME, &mut res), 0);
        assert!(res.tv_sec >= 0 && res.tv_nsec >= 0);
    }
}

fn sealed_memfd() {
    unsafe {
        let fd = memfd_create(c"rust-noexec".as_ptr(), MFD_CLOEXEC | MFD_NOEXEC_SEAL);
        assert!(fd >= 0 && check_fd(fd, FD_CLOEXEC));
        assert_eq!(fcntl(fd, F_GET_SEALS), F_SEAL_EXEC);
        assert_eq!(close(fd), 0);

        *__errno_location() = 0;
        assert_eq!(
            memfd_create(c"rust-conflict".as_ptr(), MFD_NOEXEC_SEAL | MFD_EXEC),
            -1
        );
        assert_eq!(*__errno_location(), EINVAL);
    }
}

fn eventfd_and_epoll() {
    unsafe {
        let efd = eventfd(3, EFD_CLOEXEC | EFD_NONBLOCK);
        assert!(efd >= 0 && check_fd(efd, FD_CLOEXEC));
        let mut val: eventfd_t = 0;
        assert_eq!(eventfd_read(efd, &mut val), 0);
        assert_eq!(val, 3);
        *__errno_location() = 0;
        assert_eq!(eventfd_read(efd, &mut val), -1);
        assert_eq!(*__errno_location(), EAGAIN);

        let ep = epoll_create1(EPOLL_CLOEXEC);
        assert!(ep >= 0 && check_fd(ep, FD_CLOEXEC));
        let mut ev = epoll_event {
            events: EPOLLIN as u32,
            u64: 0x0123_4567_89ab_cdef,
        };
        assert_eq!(epoll_ctl(ep, EPOLL_CTL_ADD, efd, &mut ev), 0);

        let mut out = [epoll_event { events: 0, u64: 0 }; 2];
        assert_eq!(epoll_wait(ep, out.as_mut_ptr(), 2, 0), 0);
        assert_eq!(eventfd_write(efd, 7), 0);
        assert_eq!(epoll_wait(ep, out.as_mut_ptr(), 2, 1000), 1);
        assert_ne!(out[0].events & (EPOLLIN as u32), 0);
        assert_eq!(out[0].u64, 0x0123_4567_89ab_cdef);

        let mut empty_mask: sigset_t = core::mem::zeroed();
        assert_eq!(sigemptyset(&mut empty_mask), 0);
        assert_eq!(epoll_pwait(ep, out.as_mut_ptr(), 2, 0, &empty_mask), 1);
        let short_timeout = timespec {
            tv_sec: 0,
            tv_nsec: 100_000,
        };
        assert_eq!(
            epoll_pwait2(ep, out.as_mut_ptr(), 2, &short_timeout, &empty_mask),
            1
        );

        assert_eq!(eventfd_read(efd, &mut val), 0);
        assert_eq!(val, 7);
        assert_eq!(epoll_ctl(ep, EPOLL_CTL_DEL, efd, ptr::null_mut()), 0);
        assert_eq!(close(ep), 0);
        assert_eq!(close(efd), 0);

        let ep0 = epoll_create(1);
        assert!(ep0 >= 0);
        assert_eq!(close(ep0), 0);
    }
}

fn timerfd_round_trip() {
    unsafe {
        let tfd = timerfd_create(CLOCK_BOOTTIME, TFD_CLOEXEC | TFD_NONBLOCK);
        assert!(tfd >= 0 && check_fd(tfd, FD_CLOEXEC));
        let spec = itimerspec {
            it_interval: timespec {
                tv_sec: 0,
                tv_nsec: 0,
            },
            it_value: timespec {
                tv_sec: 0,
                tv_nsec: 1_000_000,
            },
        };
        let mut old: itimerspec = core::mem::zeroed();
        assert_eq!(timerfd_settime(tfd, 0, &spec, &mut old), 0);
        assert_eq!(old.it_value.tv_sec, 0);
        assert_eq!(old.it_value.tv_nsec, 0);

        let mut curr: itimerspec = core::mem::zeroed();
        assert_eq!(timerfd_gettime(tfd, &mut curr), 0);

        let mut pfd = pollfd {
            fd: tfd,
            events: POLLIN,
            revents: 0,
        };
        assert_eq!(poll(&mut pfd, 1, 5000), 1);
        assert_ne!(pfd.revents & POLLIN, 0);

        let mut ticks: u64 = 0;
        assert_eq!(
            read(tfd, (&raw mut ticks).cast(), size_of::<u64>()),
            size_of::<u64>() as ssize_t
        );
        assert!(ticks >= 1);
        assert_eq!(close(tfd), 0);
    }
}

fn signalfd_round_trip() {
    unsafe {
        let mut mask: sigset_t = core::mem::zeroed();
        let mut old_mask: sigset_t = core::mem::zeroed();
        assert_eq!(sigemptyset(&mut mask), 0);
        assert_eq!(sigaddset(&mut mask, SIGUSR1), 0);
        assert_eq!(sigprocmask(SIG_BLOCK, &mask, &mut old_mask), 0);

        let sfd = signalfd(-1, &mask, SFD_CLOEXEC | SFD_NONBLOCK);
        assert!(sfd >= 0 && check_fd(sfd, FD_CLOEXEC));
        assert_eq!(raise(SIGUSR1), 0);

        let mut info: signalfd_siginfo = core::mem::zeroed();
        assert_eq!(size_of::<signalfd_siginfo>(), 128);
        assert_eq!(
            read(sfd, (&raw mut info).cast(), size_of::<signalfd_siginfo>()),
            size_of::<signalfd_siginfo>() as ssize_t
        );
        assert_eq!(info.ssi_signo, SIGUSR1 as u32);
        *__errno_location() = 0;
        assert_eq!(
            read(sfd, (&raw mut info).cast(), size_of::<signalfd_siginfo>()),
            -1
        );
        assert_eq!(*__errno_location(), EAGAIN);

        assert_eq!(close(sfd), 0);
        assert_eq!(sigprocmask(SIG_SETMASK, &old_mask, ptr::null_mut()), 0);
    }
}

fn inotify_round_trip() {
    let directory = c"watched";
    let before = c"watched/before";
    let after = c"watched/after";
    unsafe {
        let plain = inotify_init();
        assert!(plain >= 0 && check_fd(plain, 0));
        assert_eq!(close(plain), 0);

        let fd = inotify_init1(IN_CLOEXEC | IN_NONBLOCK);
        assert!(fd >= 0 && check_fd(fd, FD_CLOEXEC));
        assert_eq!(mkdir(directory.as_ptr(), 0o700), 0);
        assert_eq!(chdir(directory.as_ptr()), 0);
        let watch = inotify_add_watch(fd, c".".as_ptr(), IN_ONLYDIR | IN_CREATE | IN_MOVE);
        assert!(watch >= 0);
        assert_eq!(chdir(c"..".as_ptr()), 0);

        let file = open(
            before.as_ptr(),
            O_WRONLY | O_CREAT | O_EXCL,
            S_IRUSR | S_IWUSR,
        );
        assert!(file >= 0);
        assert_eq!(close(file), 0);
        assert_eq!(watch_event(fd, watch, IN_CREATE, c"before"), 0);
        assert_eq!(rename(before.as_ptr(), after.as_ptr()), 0);
        let cookie = watch_event(fd, watch, IN_MOVED_FROM, c"before");
        assert_ne!(cookie, 0);
        assert_eq!(watch_event(fd, watch, IN_MOVED_TO, c"after"), cookie);
        assert_eq!(inotify_rm_watch(fd, watch), 0);
        assert_eq!(watch_event(fd, watch, IN_IGNORED, c""), 0);
        assert_eq!(inotify_rm_watch(fd, watch), -1);
        assert_eq!(*__errno_location(), EINVAL);
        let mut event: inotify_event = core::mem::zeroed();
        assert_eq!(
            read(fd, (&raw mut event).cast(), size_of::<inotify_event>()),
            -1
        );
        assert_eq!(*__errno_location(), EAGAIN);
        assert_eq!(close(fd), 0);
        assert_eq!(unlink(after.as_ptr()), 0);
        assert_eq!(rmdir(directory.as_ptr()), 0);
    }
}

fn watch_event(fd: c_int, watch: c_int, mask: u32, name: &CStr) -> u32 {
    // Space for one short name forces the two halves of a rename into separate reads.
    #[repr(C)]
    struct Record {
        event: inotify_event,
        name: [u8; 16],
    }
    let mut record: Record = unsafe { core::mem::zeroed() };
    let bytes = unsafe { read(fd, (&raw mut record).cast(), size_of::<Record>()) };
    let event = record.event;
    assert_eq!(
        bytes,
        (size_of::<inotify_event>() + event.len as usize) as ssize_t
    );
    assert_eq!((event.wd, event.mask), (watch, mask));
    if name.is_empty() {
        assert_eq!(event.len, 0);
        return event.cookie;
    }
    let reported = &record.name[..event.len as usize];
    assert_eq!(CStr::from_bytes_until_nul(reported).unwrap(), name);
    event.cookie
}

fn pollrdhup_round_trip() {
    unsafe {
        let mut pair = [-1; 2];
        assert_eq!(
            socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pair.as_mut_ptr()),
            0
        );
        let [a, b] = pair;
        assert_eq!(shutdown(b, SHUT_WR), 0);
        let mut pfd = pollfd {
            fd: a,
            events: POLLIN | POLLRDHUP,
            revents: 0,
        };
        assert_eq!(poll(&mut pfd, 1, 5000), 1);
        assert_ne!(pfd.revents & POLLRDHUP, 0);
        assert_eq!(close(a), 0);
        assert_eq!(close(b), 0);
    }
}
