//! `close`, `dup` and `fcntl(F_DUPFD)`.
use crate::turns::{Call, caller, finish, missed, turns};
use crate::{errno_of, once_free, or_negative};
use abi::layout::dup_flag;

mod kernel {
    use abi::Answer;
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn close(caller: u32, fd: i32) -> Answer;
        pub safe fn dup(caller: u32, fd: i32, target: i32, exact: i32, cloexec: i32) -> Answer;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "wasi_snapshot_preview1.fd_close"]
        pub safe fn fd_close(fd: i32) -> i32;
        #[link_name = "runtime_proc.dup"]
        pub safe fn dup(fd: i32) -> i32;
        #[link_name = "runtime_proc.fd_dup"]
        pub safe fn fd_dup(fd: i32, target: i32, flags: i32) -> i32;
    }
}

#[unsafe(export_name = "wasi_snapshot_preview1.fd_close")]
pub extern "C" fn fd_close(fd: i32) -> i32 {
    let Some(closed) = turns(0).and_then(|()| once_free(|| kernel::close(caller(), fd))) else {
        missed(Call::Close, 0, 0);
        return slow::fd_close(fd);
    };
    finish(Call::Close, 0, errno_of(closed))
}
#[unsafe(export_name = "runtime_proc.dup")]
pub extern "C" fn dup_lowest(fd: i32) -> i32 {
    let Some(copy) = turns(0).and_then(|()| once_free(|| kernel::dup(caller(), fd, 0, 0, 0)))
    else {
        missed(Call::Dup, 0, 0);
        return slow::dup(fd);
    };
    finish(Call::Dup, 0, or_negative(copy))
}
#[unsafe(export_name = "runtime_proc.fd_dup")]
pub extern "C" fn fd_dup(fd: i32, target: i32, flags: i32) -> i32 {
    let (exact, cloexec) = (flags & dup_flag::EXACT, flags & dup_flag::CLOEXEC);
    let copy =
        turns(0).and_then(|()| once_free(|| kernel::dup(caller(), fd, target, exact, cloexec)));
    let Some(copy) = copy else {
        missed(Call::DupTo, 0, 0);
        return slow::fd_dup(fd, target, flags);
    };
    finish(Call::DupTo, 0, or_negative(copy))
}
