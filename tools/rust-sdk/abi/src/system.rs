use core::ffi::CStr;
use core::ptr;
use libc::*;

pub fn round_trip() {
    unsafe {
        let mut system: utsname = core::mem::zeroed();
        assert_eq!(uname(&mut system), 0);
        assert_eq!(CStr::from_ptr(system.sysname.as_ptr()), c"wasi");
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
