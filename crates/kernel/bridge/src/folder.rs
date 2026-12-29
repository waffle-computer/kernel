//! `chdir` and `fchdir`.
use crate::names::reap;
use crate::onward::through;
use crate::registers;
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::{errno_of, once_free, with_path};
use abi::start::AT_CWD;

mod kernel {
    use abi::Answer;
    // SAFETY: the kernel's module offers a function with this type. It takes numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn fchdir(caller: u32, fd: i32) -> Answer;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "runtime_fs.chdir"]
        pub safe fn chdir(path: u32, bytes: u32) -> i32;
        #[link_name = "runtime_fs.fchdir"]
        pub safe fn fchdir(fd: i32) -> i32;
    }
}

#[unsafe(export_name = "runtime_fs.chdir")]
pub extern "C" fn chdir(path: u32, bytes: u32) -> Done {
    through(
        Call::GoTo,
        path,
        bytes,
        0,
        |led, path| {
            let gone = with_path(led, AT_CWD, path, |from, path| {
                registers::chdir(from, 0, path)
            })?;
            reap();
            Some(errno_of(gone))
        },
        || slow::chdir(path, bytes),
    )
}
#[unsafe(export_name = "runtime_fs.fchdir")]
pub extern "C" fn fchdir(fd: i32) -> Done {
    const CALL: Call = Call::GoToOpen;
    turns(0);
    match once_free(|| crate::onward::on_file(fd, || kernel::fchdir(caller(), fd))) {
        Some(gone) => {
            reap();
            finish(CALL, 0, errno_of(gone))
        }
        None => elsewhere(CALL, 0, 0, || slow::fchdir(fd)),
    }
}
