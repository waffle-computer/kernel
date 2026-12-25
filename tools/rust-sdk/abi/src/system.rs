use core::ffi::CStr;
use core::ptr;
use libc::*;

pub fn round_trip() {
    unsafe {
        let mut system: utsname = core::mem::zeroed();
        assert_eq!(uname(&mut system), 0);
        assert_eq!(CStr::from_ptr(system.sysname.as_ptr()), c"Linux");
        assert_eq!(CStr::from_ptr(system.machine.as_ptr()), c"wasm32");
        assert_ne!(system.release[0], 0);
        assert!(sysconf(_SC_ARG_MAX) > 0);
        assert_eq!(sysconf(_SC_NGROUPS_MAX), 32);
        assert_eq!(sysconf(_SC_GETGR_R_SIZE_MAX), -1);
        assert_eq!(sysconf(_SC_PAGE_SIZE), sysconf(_SC_PAGESIZE));
        assert_eq!(sleep(0), 0);
        assert_eq!(alarm(0), 0);
        assert!(gettid() > 0);
        let mut info: siginfo_t = core::mem::zeroed();
        *__errno_location() = 0;
        assert_eq!(waitid(P_ALL, 0, &mut info, WEXITED | WNOHANG), -1);
        assert_eq!(*__errno_location(), ECHILD);
    }
    missing_command();
    filesystems();
    kernel_facts();
    aligned_memory();
}

fn errno() -> c_int {
    unsafe { *__errno_location() }
}

// statfs names procfs by path and through a path-only descriptor, which reads nothing.
fn filesystems() {
    unsafe {
        let mut by_path: statfs = core::mem::zeroed();
        assert_eq!(statfs(c"/proc".as_ptr(), &mut by_path), 0);
        assert_eq!(by_path.f_type, PROC_SUPER_MAGIC);
        let fd = open(c"/proc".as_ptr(), O_PATH | O_DIRECTORY | O_CLOEXEC);
        assert!(fd >= 0);
        let mut by_fd: statfs = core::mem::zeroed();
        assert_eq!(fstatfs(fd, &mut by_fd), 0);
        assert_eq!(by_fd.f_type, PROC_SUPER_MAGIC);
        let mut byte = 0u8;
        assert_eq!(read(fd, (&raw mut byte).cast(), 1), -1);
        assert_eq!(errno(), EBADF);
        assert_eq!(close(fd), 0);
    }
}

fn kernel_facts() {
    unsafe {
        let mut info: sysinfo = core::mem::zeroed();
        assert_eq!(sysinfo(&mut info), 0);
        assert!(info.procs > 0 && info.mem_unit > 0 && info.totalram > 0);
        let mut bytes = [0u8; 16];
        let length = bytes.len();
        assert_eq!(
            getrandom(bytes.as_mut_ptr().cast(), length, GRND_NONBLOCK),
            length as ssize_t
        );
        *__errno_location() = 0;
        assert_eq!(syscall(0), -1);
        assert_eq!(errno(), ENOSYS);
    }
    assert_eq!((SIGRTMIN(), SIGRTMAX()), (35, 64));
}

fn aligned_memory() {
    const SIZE: size_t = 100;
    for alignment in [16, 64, 4096, 65536] {
        unsafe {
            let memory: *mut u8 = memalign(alignment, SIZE).cast();
            assert!(!memory.is_null());
            assert_eq!(memory as usize % alignment, 0);
            ptr::write_bytes(memory, 1, SIZE);
            free(memory.cast());
        }
    }
}

fn missing_command() {
    let path = c"/bin/missing".as_ptr();
    let argv = [path, ptr::null()];
    let envp = [ptr::null()];
    unsafe {
        assert_eq!(execv(path, argv.as_ptr()), -1);
        assert_eq!(*__errno_location(), ENOENT);
        assert_eq!(execve(path, argv.as_ptr(), envp.as_ptr()), -1);
        assert_eq!(*__errno_location(), ENOENT);
    }
}
