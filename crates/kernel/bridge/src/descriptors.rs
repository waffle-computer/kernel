//! `close`, `dup` and `fcntl(F_DUPFD)`.
use crate::*;
use abi::Answer;
use abi::layout::dup_flag;

mod kernel {
    use abi::Answer;
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub fn close(caller: u32, fd: i32) -> Answer;
        pub fn dup(caller: u32, fd: i32, target: i32, exact: i32, cloexec: i32) -> Answer;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "wasi_snapshot_preview1.fd_close"]
        pub fn fd_close(fd: i32) -> i32;
        #[link_name = "runtime_proc.dup"]
        pub fn dup(fd: i32) -> i32;
        #[link_name = "runtime_proc.fd_dup"]
        pub fn fd_dup(fd: i32, target: i32, flags: i32) -> i32;
    }
}

#[unsafe(export_name = "wasi_snapshot_preview1.fd_close")]
pub unsafe extern "C" fn fd_close(fd: i32) -> i32 {
    let result = if has_turns(0) {
        once_free!(kernel::close(caller(), fd))
    } else {
        Answer::NOT_HERE
    };
    if result == Answer::NOT_HERE {
        missed(Call::Close, 0, 0);
        return slow::fd_close(fd);
    }
    answer(Call::Close, errno_of(result), 0)
}
#[unsafe(export_name = "runtime_proc.dup")]
pub unsafe extern "C" fn dup_lowest(fd: i32) -> i32 {
    let result = if has_turns(0) {
        once_free!(kernel::dup(caller(), fd, 0, 0, 0))
    } else {
        Answer::NOT_HERE
    };
    if result == Answer::NOT_HERE {
        missed(Call::Dup, 0, 0);
        return slow::dup(fd);
    }
    answer(Call::Dup, result.0, 0)
}
#[unsafe(export_name = "runtime_proc.fd_dup")]
pub unsafe extern "C" fn fd_dup(fd: i32, target: i32, flags: i32) -> i32 {
    let result = if has_turns(0) {
        once_free!(kernel::dup(
            caller(),
            fd,
            target,
            flags & dup_flag::EXACT,
            flags & dup_flag::CLOEXEC
        ))
    } else {
        Answer::NOT_HERE
    };
    if result == Answer::NOT_HERE {
        missed(Call::DupTo, 0, 0);
        return slow::fd_dup(fd, target, flags);
    }
    answer(Call::DupTo, result.0, 0)
}
