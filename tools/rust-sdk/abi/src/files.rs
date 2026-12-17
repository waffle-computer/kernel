use core::ffi::CStr;
use core::ptr;
use libc::*;

unsafe extern "C" {
    fn check_file(fd: c_int, metadata: *const stat, position: off_t, modified: time_t) -> bool;
    fn check_fd(fd: c_int, flags: c_int) -> bool;
}

const NAME: &CStr = c"waffle-abi-raw-\xff";
const OTHER_FILE: &CStr = c"waffle-abi";
const MODE: mode_t = S_IRUSR | S_IWUSR;
const POSITION: off_t = (1 << 33) + 123;
const AFTER_2038: time_t = 2_200_000_000;

pub fn round_trip() {
    temporary_file();
    nodes();
    shared_memory_files();
    unsafe {
        let dir = open(c".".as_ptr(), O_RDONLY | O_DIRECTORY | O_CLOEXEC);
        assert!(dir >= 0 && check_fd(dir, FD_CLOEXEC));
        let flags = O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC;
        let fd = openat(dir, NAME.as_ptr(), flags, MODE);
        assert!(fd >= 0 && check_fd(fd, FD_CLOEXEC));
        let ino = metadata(fd);
        descriptors(fd);
        assert_eq!(close(fd), 0);
        let entries = fdopendir(dir);
        assert!(!entries.is_null());
        assert!(find(entries, ino));
        assert_eq!(closedir(entries), 0);
        assert_eq!(unlink(NAME.as_ptr()), 0);
        *__errno_location() = EBUSY;
        assert_eq!(open(NAME.as_ptr(), O_RDONLY), -1);
        assert_eq!(*__errno_location(), ENOENT);
        let created = open(OTHER_FILE.as_ptr(), flags, MODE);
        assert!(created >= 0 && check_fd(created, FD_CLOEXEC));
        assert_eq!(close(created), 0);
        assert_eq!(unlink(OTHER_FILE.as_ptr()), 0);
    }
}

fn metadata(fd: c_int) -> ino_t {
    let time = timespec {
        tv_sec: AFTER_2038,
        tv_nsec: 123456789,
    };
    let times = [
        timespec {
            tv_sec: 0,
            tv_nsec: UTIME_OMIT,
        },
        time,
    ];
    unsafe {
        assert_eq!(lseek(fd, POSITION, SEEK_SET), POSITION);
        assert_eq!(futimens(fd, times.as_ptr()), 0);
        let mut metadata: stat = core::mem::zeroed();
        assert_eq!(fstat(fd, &mut metadata), 0);
        assert_eq!(metadata.st_mtim.tv_sec, time.tv_sec);
        assert_eq!(metadata.st_mtim.tv_nsec, time.tv_nsec);
        assert_eq!(metadata.st_mode, S_IFREG | MODE);
        assert_eq!(metadata.st_size, 0);
        assert!(check_file(fd, &metadata, POSITION, AFTER_2038));
        metadata.st_ino
    }
}

fn find(dir: *mut DIR, ino: ino_t) -> bool {
    loop {
        let entry = unsafe { readdir(dir) };
        if entry.is_null() {
            return false;
        }
        // The C flexible member extends past Rust's zero-length d_name.
        let field: *const [c_char; 0] = unsafe { ptr::addr_of!((*entry).d_name) };
        let name = unsafe { CStr::from_ptr(field.cast()) };
        if name == NAME {
            return unsafe { (*entry).d_ino == ino && (*entry).d_type == DT_REG };
        }
    }
}

fn descriptors(fd: c_int) {
    const MINIMUM: c_int = 23;
    unsafe {
        let other = fcntl(fd, F_DUPFD_CLOEXEC, MINIMUM);
        assert!(other >= MINIMUM && check_fd(other, FD_CLOEXEC));
        assert_eq!(fcntl(other, F_SETFD, 0), 0);
        assert!(check_fd(other, 0) && check_fd(fd, FD_CLOEXEC));
        assert_eq!(flock(fd, LOCK_EX | LOCK_NB), 0);
        assert_eq!(flock(other, LOCK_UN), 0);
        assert_eq!(close(other), 0);
        let mut ends = [-1; 2];
        assert_eq!(pipe2(ends.as_mut_ptr(), O_CLOEXEC), 0);
        let [reader, writer] = ends;
        assert!(check_fd(reader, FD_CLOEXEC) && check_fd(writer, FD_CLOEXEC));
        let enabled: c_int = 1;
        assert_eq!(ioctl(reader, FIONBIO, &raw const enabled), 0);
        let mut byte = 0u8;
        assert_eq!(read(reader, (&raw mut byte).cast(), 1), -1);
        assert_eq!(*__errno_location(), EAGAIN);
        assert_eq!(close(writer), 0);
        let mut ready = core::mem::zeroed();
        FD_SET(reader, &mut ready);
        let now = timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        assert_eq!(
            pselect(
                reader + 1,
                &mut ready,
                ptr::null_mut(),
                ptr::null_mut(),
                &now,
                ptr::null()
            ),
            1
        );
        assert!(FD_ISSET(reader, &ready));
        let mut pfd = pollfd {
            fd: reader,
            events: POLLIN,
            revents: 0,
        };
        assert_eq!(ppoll(&mut pfd, 1, &now, ptr::null()), 1);
        assert_ne!(pfd.revents & POLLHUP, 0);
        assert_eq!(read(reader, (&raw mut byte).cast(), 1), 0);
        assert_eq!(close(reader), 0);
    }
}

fn temporary_file() {
    let mut template = *b"file-XXXXXX\0";
    let path = template.as_mut_ptr().cast();
    unsafe {
        let fd = mkstemp(path);
        assert!(fd >= 0);
        assert_eq!(pathconf(path, _PC_PATH_MAX), PATH_MAX as c_long);
        assert_eq!(fpathconf(fd, _PC_NAME_MAX), pathconf(path, _PC_NAME_MAX));
        assert_eq!(posix_fadvise(fd, 0, 1, POSIX_FADV_SEQUENTIAL), 0);
        assert_eq!(posix_fallocate(fd, 0, 1), 0);
        let stamp = timeval {
            tv_sec: AFTER_2038,
            tv_usec: 123456,
        };
        assert_eq!(utimes(path, [stamp, stamp].as_ptr()), 0);
        let mut st: stat = core::mem::zeroed();
        assert_eq!(fstat(fd, &mut st), 0);
        assert_eq!(st.st_size, 1);
        assert_eq!(st.st_mtim.tv_sec, AFTER_2038);
        assert_eq!(st.st_mtim.tv_nsec, 123456000);
        let mut by_path: statvfs = core::mem::zeroed();
        assert_eq!(statvfs(path, &mut by_path), 0);
        assert!(by_path.f_bsize > 0 && by_path.f_frsize > 0);
        let mut by_fd: statvfs = core::mem::zeroed();
        assert_eq!(fstatvfs(fd, &mut by_fd), 0);
        assert_eq!(by_fd.f_fsid, by_path.f_fsid);
        assert_eq!(by_fd.f_namemax, by_path.f_namemax);
        assert_eq!(close(fd), 0);
        assert_eq!(unlink(path), 0);
        let mut otemp = *b"ofile-XXXXXX\0";
        let opath = otemp.as_mut_ptr().cast();
        let ofd = mkostemp(opath, O_CLOEXEC);
        assert!(ofd >= 0 && check_fd(ofd, FD_CLOEXEC));
        assert_eq!(close(ofd), 0);
        assert_eq!(unlink(opath), 0);
    }
}

fn nodes() {
    let mut template = *b"dir-XXXXXX\0";
    let path = template.as_mut_ptr().cast();
    let fifo = c"fifo".as_ptr();
    unsafe {
        assert_eq!(mkdtemp(path), path);
        let dir = open(path, O_RDONLY | O_DIRECTORY);
        assert!(dir >= 0);
        assert_eq!(mknodat(dir, fifo, S_IFIFO | MODE, 0), 0);
        let mut st: stat = core::mem::zeroed();
        assert_eq!(fstatat(dir, fifo, &mut st, 0), 0);
        assert_eq!(st.st_mode & S_IFMT, S_IFIFO);
        assert_eq!(unlinkat(dir, fifo, 0), 0);
        assert_eq!(close(dir), 0);
        assert_eq!(rmdir(path), 0);
        assert_eq!(mknod(path, S_IFREG | MODE, 0), 0);
        assert_eq!(unlink(path), 0);
    }
}

fn shared_memory_files() {
    const PAGE: size_t = 65536;
    unsafe {
        let fd = memfd_create(c"abi-memfd".as_ptr(), MFD_ALLOW_SEALING | MFD_CLOEXEC);
        assert!(fd >= 0 && check_fd(fd, FD_CLOEXEC));
        assert_eq!(fcntl(fd, F_GET_SEALS), 0);
        assert_eq!(ftruncate(fd, PAGE as off_t), 0);

        let mapped = mmap(
            ptr::null_mut(),
            PAGE,
            PROT_READ | PROT_WRITE,
            MAP_SHARED,
            fd,
            0,
        );
        if cfg!(target_feature = "atomics") {
            assert_ne!(mapped, MAP_FAILED);
            let payload = b"rust-shared";
            ptr::copy_nonoverlapping(payload.as_ptr(), mapped.cast::<u8>(), payload.len());
            let mut got = [0u8; 11];
            assert_eq!(pread(fd, got.as_mut_ptr().cast(), got.len(), 0), 11);
            assert_eq!(&got, payload);
            assert_eq!(madvise(mapped, PAGE, MADV_SEQUENTIAL), 0);
            assert_eq!(posix_madvise(mapped, PAGE, POSIX_MADV_WILLNEED), 0);
            assert_eq!(munmap(mapped, PAGE), 0);
        } else {
            assert_eq!(mapped, MAP_FAILED);
            assert_eq!(*__errno_location(), ENOTSUP);
        }

        let anon = mmap(
            ptr::null_mut(),
            PAGE,
            PROT_READ | PROT_WRITE,
            MAP_PRIVATE | MAP_ANON,
            -1,
            0,
        );
        assert_ne!(anon, MAP_FAILED);
        *anon.cast::<u8>() = 0x5a;
        assert_eq!(msync(anon, PAGE, MS_SYNC), 0);
        *__errno_location() = EAGAIN;
        assert_eq!(posix_madvise(anon, PAGE, POSIX_MADV_DONTNEED), 0);
        assert_eq!(*__errno_location(), EAGAIN);
        assert_eq!(*anon.cast::<u8>(), 0x5a);
        assert_eq!(madvise(anon, PAGE, MADV_DONTNEED), 0);
        assert_eq!(*anon.cast::<u8>(), 0);
        *__errno_location() = 0;
        assert_eq!(mlock(anon, PAGE), -1);
        assert_eq!(*__errno_location(), ENOSYS);
        *__errno_location() = 0;
        assert_eq!(munlock(anon, PAGE), -1);
        assert_eq!(*__errno_location(), ENOSYS);
        assert_eq!(munmap(anon, PAGE), 0);

        let seals = F_SEAL_SHRINK | F_SEAL_GROW | F_SEAL_WRITE | F_SEAL_SEAL;
        assert_eq!(fcntl(fd, F_ADD_SEALS, seals), 0);
        assert_eq!(fcntl(fd, F_GET_SEALS), seals);
        assert_eq!(close(fd), 0);

        let shm_name = c"/waffle-abi-shm".as_ptr();
        let shm = shm_open(shm_name, O_CREAT | O_EXCL | O_RDWR, MODE);
        assert!(shm >= 0);
        assert_eq!(write(shm, b"shm".as_ptr().cast(), 3), 3);
        let mut sbuf = [0u8; 3];
        assert_eq!(pread(shm, sbuf.as_mut_ptr().cast(), 3, 0), 3);
        assert_eq!(&sbuf, b"shm");
        assert_eq!(close(shm), 0);
        assert_eq!(shm_unlink(shm_name), 0);
    }
}
