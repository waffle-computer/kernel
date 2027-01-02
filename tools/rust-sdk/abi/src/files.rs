use crate::macros::{assert_same_set, set_of};
use core::ffi::CStr;
use core::{ptr, slice};
use libc::*;

unsafe extern "C" {
    fn check_file(fd: c_int, metadata: *const stat, position: off_t, modified: time_t) -> bool;
    fn check_fd(fd: c_int, flags: c_int) -> bool;
}

const NAME: &CStr = c"waffle-abi-raw-\xff";
const OTHER_FILE: &CStr = c"waffle-abi";
const MODE: mode_t = S_IRUSR | S_IWUSR;
// Exercise the high word of off_t within the filesystem's page map.
const POSITION: off_t = (1 << 32) + 123;
const AFTER_2038: time_t = 2_200_000_000;

pub fn round_trip() {
    temporary_file();
    nodes();
    anonymous_mapping();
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
    let accessed = timespec {
        tv_sec: AFTER_2038 + 1,
        tv_nsec: 999_999_999,
    };
    let modified = timespec {
        tv_sec: AFTER_2038,
        tv_nsec: 123_456_789,
    };
    let keep = timespec {
        tv_sec: 0,
        tv_nsec: UTIME_OMIT,
    };
    unsafe {
        assert_eq!(lseek(fd, POSITION, SEEK_SET), POSITION);
        assert_eq!(futimens(fd, [accessed, accessed].as_ptr()), 0);
        assert_eq!(futimens(fd, [keep, modified].as_ptr()), 0);
        let mut metadata: stat = core::mem::zeroed();
        assert_eq!(fstat(fd, &mut metadata), 0);
        assert_eq!(metadata.st_atime, accessed.tv_sec);
        assert_eq!(metadata.st_atime_nsec, accessed.tv_nsec);
        assert_eq!(metadata.st_mtime, modified.tv_sec);
        assert_eq!(metadata.st_mtime_nsec, modified.tv_nsec);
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
        let name = unsafe { CStr::from_ptr(ptr::addr_of!((*entry).d_name).cast()) };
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
        let now = timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        let select = |ready: &mut fd_set| {
            pselect(
                reader + 1,
                ready,
                ptr::null_mut(),
                ptr::null_mut(),
                &now,
                ptr::null(),
            )
        };
        let mut ready = set_of([reader]);
        assert_eq!(select(&mut ready), 0);
        assert_same_set(&ready, &set_of([]));
        assert_eq!(close(writer), 0);
        ready = set_of([reader]);
        assert_eq!(select(&mut ready), 1);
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
        assert_eq!(write(fd, b"x".as_ptr().cast(), 1), 1);
        let stamp = timeval {
            tv_sec: AFTER_2038,
            tv_usec: 123456,
        };
        assert_eq!(utimes(path, [stamp, stamp].as_ptr()), 0);
        let mut st: stat = core::mem::zeroed();
        assert_eq!(fstat(fd, &mut st), 0);
        assert_eq!(st.st_size, 1);
        assert_eq!(st.st_mtime, AFTER_2038);
        assert_eq!(st.st_mtime_nsec, 123456000);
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
        assert_eq!(posix_fallocate(ofd, 1, 4096), 0);
        assert_eq!(fstat(ofd, &mut st), 0);
        assert_eq!(st.st_size, 4097);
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

const PAGE: size_t = 65536;

fn anonymous_mapping() {
    unsafe {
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
        assert_eq!(madvise(anon, PAGE, MADV_SEQUENTIAL), 0);
        assert_eq!(posix_madvise(anon, PAGE, POSIX_MADV_WILLNEED), 0);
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
    }
}

fn shared_memory_files() {
    unsafe {
        let fd = memfd_create(c"abi-memfd".as_ptr(), MFD_ALLOW_SEALING | MFD_CLOEXEC);
        assert!(fd >= 0 && check_fd(fd, FD_CLOEXEC));
        assert_eq!(fcntl(fd, F_GET_SEALS), 0);
        assert_eq!(ftruncate(fd, PAGE as off_t), 0);
        assert_eq!(fcntl(fd, F_ADD_SEALS, F_SEAL_SHRINK), 0);
        assert_eq!(fcntl(fd, F_GET_SEALS), F_SEAL_SHRINK);
        *__errno_location() = 0;
        assert_eq!(ftruncate(fd, 0), -1);
        assert_eq!(*__errno_location(), EPERM);
        assert_eq!(close(fd), 0);

        let shm_name = c"/waffle-abi-shm".as_ptr();
        let shm = shm_open(shm_name, O_CREAT | O_EXCL | O_RDWR, MODE);
        assert!(shm >= 0);
        assert_eq!(write(shm, b"shm".as_ptr().cast(), 3), 3);
        let mut sbuf = [0u8; 3];
        assert_eq!(pread(shm, sbuf.as_mut_ptr().cast(), 3, 0), 3);
        assert_eq!(&sbuf, b"shm");
        assert_eq!(ftruncate(shm, PAGE as off_t), 0);
        *__errno_location() = 0;
        let mapped = mmap(
            ptr::null_mut(),
            PAGE,
            PROT_READ | PROT_WRITE,
            MAP_SHARED,
            shm,
            0,
        );
        if cfg!(target_feature = "atomics") {
            assert_ne!(mapped, MAP_FAILED);
            assert_eq!(slice::from_raw_parts(mapped.cast::<u8>(), 3), b"shm");
            *mapped.cast::<u8>() = b'S';
            assert_eq!(pread(shm, sbuf.as_mut_ptr().cast(), 3, 0), 3);
            assert_eq!(&sbuf, b"Shm");
            assert_eq!(munmap(mapped, PAGE), 0);
        } else {
            // Only a program with shared memory can map a file as shared.
            assert_eq!(mapped, MAP_FAILED);
            assert_eq!(*__errno_location(), ENOTSUP);
        }
        assert_eq!(close(shm), 0);
        assert_eq!(shm_unlink(shm_name), 0);
    }
}
