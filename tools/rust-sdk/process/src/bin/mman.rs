use core::mem::zeroed;
use core::ptr;
use memmap2::{Advice, MmapMut, MmapOptions, UncheckedAdvice};
use std::ffi::CStr;
use std::fs::File;
use std::io::{self, Write};
use std::os::fd::FromRawFd;

const WASM_PAGE: usize = 65_536;

fn errno() -> libc::c_int {
    unsafe { *libc::__errno_location() }
}

fn set_errno(value: libc::c_int) {
    unsafe { *libc::__errno_location() = value };
}

fn check_pread(fd: libc::c_int, expected: &[u8]) {
    let mut got = vec![0u8; expected.len()];
    assert_eq!(
        unsafe { libc::pread(fd, got.as_mut_ptr().cast(), got.len(), 0) },
        expected.len() as libc::ssize_t,
    );
    assert_eq!(got, expected);
}

fn test_libc_mman_controls() {
    unsafe {
        let anon = libc::mmap(
            ptr::null_mut(),
            2 * WASM_PAGE,
            libc::PROT_READ | libc::PROT_WRITE,
            libc::MAP_PRIVATE | libc::MAP_ANON,
            -1,
            0,
        );
        assert_ne!(anon, libc::MAP_FAILED);
        {
            let bytes = core::slice::from_raw_parts_mut(anon.cast::<u8>(), 2 * WASM_PAGE);
            bytes[0] = 0x55;
            bytes[WASM_PAGE - 1] = 0xaa;
            bytes[WASM_PAGE] = 0x33;
        }

        assert_eq!(libc::msync(anon, 2 * WASM_PAGE, libc::MS_SYNC), 0);
        assert_eq!(libc::msync(anon, WASM_PAGE, libc::MS_ASYNC), 0);
        set_errno(0);
        assert_eq!(
            libc::msync(anon, WASM_PAGE, libc::MS_ASYNC | libc::MS_SYNC),
            -1
        );
        assert_eq!(errno(), libc::EINVAL);

        for advice in [
            libc::MADV_NORMAL,
            libc::MADV_RANDOM,
            libc::MADV_SEQUENTIAL,
            libc::MADV_WILLNEED,
        ] {
            assert_eq!(libc::madvise(anon, 2 * WASM_PAGE, advice), 0);
        }

        for advice in [
            libc::POSIX_MADV_NORMAL,
            libc::POSIX_MADV_RANDOM,
            libc::POSIX_MADV_SEQUENTIAL,
            libc::POSIX_MADV_WILLNEED,
            libc::POSIX_MADV_DONTNEED,
        ] {
            set_errno(libc::EAGAIN);
            assert_eq!(
                libc::posix_madvise(anon.cast::<u8>().add(7).cast(), WASM_PAGE, advice),
                0
            );
            assert_eq!(errno(), libc::EAGAIN);
        }
        {
            let bytes = core::slice::from_raw_parts(anon.cast::<u8>(), 2 * WASM_PAGE);
            assert_eq!(
                (bytes[0], bytes[WASM_PAGE - 1], bytes[WASM_PAGE]),
                (0x55, 0xaa, 0x33)
            );
        }

        set_errno(libc::EAGAIN);
        assert_eq!(libc::posix_madvise(anon, WASM_PAGE, 999), libc::EINVAL);
        assert_eq!(errno(), libc::EAGAIN);

        assert_eq!(libc::madvise(anon, WASM_PAGE, libc::MADV_DONTNEED), 0);
        let bytes = core::slice::from_raw_parts(anon.cast::<u8>(), 2 * WASM_PAGE);
        assert!(bytes[..WASM_PAGE].iter().all(|&b| b == 0));
        assert_eq!(bytes[WASM_PAGE], 0x33);

        set_errno(0);
        assert_eq!(libc::mlock(anon, WASM_PAGE), -1);
        assert_eq!(errno(), libc::ENOSYS);
        set_errno(0);
        assert_eq!(libc::munlock(anon, WASM_PAGE), -1);
        assert_eq!(errno(), libc::ENOSYS);
        assert_eq!(libc::munmap(anon, 2 * WASM_PAGE), 0);
    }
}

fn test_memmap2_anon() -> io::Result<()> {
    let mut anon = MmapMut::map_anon(WASM_PAGE)?;
    anon[0] = 0x11;
    anon[WASM_PAGE - 1] = 0x22;
    anon.flush()?;
    anon.flush_async()?;
    anon.advise(Advice::Sequential)?;
    unsafe { anon.unchecked_advise(UncheckedAdvice::DontNeed)? };
    assert_eq!((anon[0], anon[WASM_PAGE - 1]), (0, 0));
    assert_eq!(anon.lock().unwrap_err().raw_os_error(), Some(libc::ENOSYS));
    assert_eq!(
        anon.unlock().unwrap_err().raw_os_error(),
        Some(libc::ENOSYS)
    );
    Ok(())
}

fn check_readonly(file: &File, payload: &[u8]) -> io::Result<()> {
    // SAFETY: Only this command owns the file and it does not write while mapped.
    let readonly = unsafe { MmapOptions::new().len(WASM_PAGE).map(file)? };
    assert_eq!(&readonly[..payload.len()], payload);
    readonly.advise(Advice::WillNeed)
}

fn test_regular_file() -> io::Result<()> {
    let mut file = File::create_new("mapped")?;
    let payload = b"memmap2-regular";
    file.set_len(WASM_PAGE as u64)?;
    file.write_all(payload)?;
    check_readonly(&file, payload)
}

fn test_memmap2_file_backed(
    fd: libc::c_int,
    payload: &[u8],
    write_error: Option<libc::c_int>,
) -> io::Result<()> {
    assert_eq!(unsafe { libc::ftruncate(fd, WASM_PAGE as libc::off_t) }, 0);
    // SAFETY: Caller hands over an open, uniquely owned descriptor.
    let file = unsafe { File::from_raw_fd(fd) };

    if let Some(expected) = write_error {
        set_errno(0);
        let err = unsafe { MmapMut::map_mut(&file) }.unwrap_err();
        assert_eq!(err.raw_os_error(), Some(expected));
        assert_eq!(
            unsafe { libc::pwrite(fd, payload.as_ptr().cast(), payload.len(), 0) },
            payload.len() as libc::ssize_t,
        );
    } else {
        let mut writable = unsafe { MmapMut::map_mut(&file)? };
        writable[..payload.len()].copy_from_slice(payload);
        writable.advise(Advice::Sequential)?;
        check_pread(fd, payload);
        drop(writable);
        check_pread(fd, payload);
    }

    check_readonly(&file, payload)
}

fn test_memmap2_shared_files(mode: Option<&str>) -> io::Result<()> {
    set_errno(0);
    let memfd = unsafe {
        libc::memfd_create(
            c"rust-memmap2".as_ptr(),
            libc::MFD_CLOEXEC | libc::MFD_ALLOW_SEALING,
        )
    };
    let write_error = match mode {
        None => {
            assert_eq!(memfd, -1);
            assert_eq!(errno(), libc::ENOSYS);
            Some(libc::ENOSYS)
        }
        Some("shared-files") => {
            assert!(memfd >= 0);
            let error = (!cfg!(target_feature = "atomics")).then_some(libc::ENOTSUP);
            test_memmap2_file_backed(memfd, b"memmap2-memfd", error)?;
            error
        }
        Some(other) => panic!("unknown mman case {other}"),
    };

    let shm_name: &CStr = c"/waffle-rust-memmap2-shm";
    let shm = unsafe {
        libc::shm_open(
            shm_name.as_ptr(),
            libc::O_CREAT | libc::O_EXCL | libc::O_RDWR,
            0o600,
        )
    };
    assert!(shm >= 0);
    let result = test_memmap2_file_backed(shm, b"memmap2-shm", write_error);
    assert_eq!(unsafe { libc::shm_unlink(shm_name.as_ptr()) }, 0);
    result
}

fn test_ppoll_mkostemp_and_gettid() {
    assert_eq!(libc::PIPE_BUF, 4096);
    assert_eq!(libc::TIOCSCTTY, 0x540e);

    unsafe {
        let mut ends = [-1; 2];
        assert_eq!(libc::pipe2(ends.as_mut_ptr(), libc::O_CLOEXEC), 0);
        let [reader, writer] = ends;
        let mut pfd = libc::pollfd {
            fd: reader,
            events: libc::POLLIN,
            revents: 0,
        };
        let zero = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        let mut mask: libc::sigset_t = zeroed();
        assert_eq!(libc::sigemptyset(&mut mask), 0);
        assert_eq!(libc::ppoll(&mut pfd, 1, &zero, &mask), 0);

        let byte = b'p';
        assert_eq!(libc::write(writer, (&raw const byte).cast(), 1), 1);
        assert_eq!(libc::ppoll(&mut pfd, 1, &zero, &mask), 1);
        assert_ne!(pfd.revents & libc::POLLIN, 0);
        let mut got = 0u8;
        assert_eq!(libc::read(reader, (&raw mut got).cast(), 1), 1);
        assert_eq!(got, byte);
        assert_eq!(libc::close(writer), 0);

        pfd.revents = 0;
        assert_eq!(libc::ppoll(&mut pfd, 1, &zero, &mask), 1);
        assert_ne!(pfd.revents & libc::POLLHUP, 0);
        assert_eq!(libc::close(reader), 0);

        let mut template = *b"/work/rust-mkostemp-XXXXXX\0";
        let path = template.as_mut_ptr().cast();
        let fd = libc::mkostemp(path, libc::O_CLOEXEC);
        assert!(fd >= 0);
        assert_eq!(
            libc::fcntl(fd, libc::F_GETFD) & libc::FD_CLOEXEC,
            libc::FD_CLOEXEC
        );
        assert_eq!(libc::write(fd, b"tmp".as_ptr().cast(), 3), 3);
        check_pread(fd, b"tmp");
        assert_eq!(libc::close(fd), 0);
        assert_eq!(libc::unlink(path), 0);

        let main_tid = libc::gettid();
        assert!(main_tid > 0);
        assert_eq!(main_tid, libc::getpid());
        if cfg!(target_feature = "atomics") {
            let child_tid = std::thread::spawn(|| libc::gettid()).join().unwrap();
            assert!(child_tid > 0);
            assert_ne!(child_tid, main_tid);
        }
    }
}

fn main() -> io::Result<()> {
    test_libc_mman_controls();
    test_memmap2_anon()?;
    test_regular_file()?;
    test_ppoll_mkostemp_and_gettid();
    let mode = std::env::args().nth(1);
    test_memmap2_shared_files(mode.as_deref())?;
    println!("mman {} ok", mode.as_deref().unwrap_or("ENOSYS"));
    Ok(())
}
