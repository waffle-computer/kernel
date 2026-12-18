//! Errors and checks shared by every case, printed as the C fixtures print them.

use std::ffi::CStr;

pub fn fail(what: &str) -> ! {
    println!("FAILED {what} (errno {})", errno());
    std::process::exit(1)
}

pub fn check(ok: bool, what: &str) {
    if !ok {
        fail(what)
    }
}

pub fn errno() -> libc::c_int {
    std::io::Error::last_os_error().raw_os_error().unwrap_or(0)
}

pub fn error_name(error: libc::c_int) -> &'static str {
    match error {
        0 => "ok",
        libc::EBADF => "EBADF",
        libc::EACCES => "EACCES",
        libc::EPERM => "EPERM",
        libc::ENOENT => "ENOENT",
        libc::ENOTTY => "ENOTTY",
        libc::EINVAL => "EINVAL",
        libc::EMFILE => "EMFILE",
        libc::EIO => "EIO",
        libc::EFAULT => "EFAULT",
        libc::ESRCH => "ESRCH",
        libc::ENOSYS => "ENOSYS",
        libc::EAGAIN => "EAGAIN",
        libc::ERANGE => "ERANGE",
        _ => "other",
    }
}

/// "ok" when a call succeeds, otherwise its errno name.
pub fn outcome<T: Into<i64>>(result: T) -> &'static str {
    if result.into() < 0 {
        error_name(errno())
    } else {
        "ok"
    }
}

pub fn flag(value: bool) -> i32 {
    i32::from(value)
}

pub fn cstr(bytes: &[u8]) -> &CStr {
    CStr::from_bytes_with_nul(bytes).unwrap()
}

pub fn read_link(path: &str) -> Option<String> {
    std::fs::read_link(path)
        .ok()
        .map(|target| target.to_string_lossy().into_owned())
}
