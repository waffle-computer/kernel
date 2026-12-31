//! `fd_sync`, `fd_datasync` and `sync`.
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::waits::{Handled, Tries};
use crate::{Here, errno_of, once_free_long, once_free_long_here};
use abi::Failure;

mod kernel {
    use abi::{LongAnswer, Reply};
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn save(caller: u32, fd: i32) -> LongAnswer;
        pub safe fn save_all(caller: u32) -> LongAnswer;
        pub safe fn saved(caller: u32, ticket: i32) -> Reply;
    }
}
/// For files in a folder of the computer.
mod slow {
    // SAFETY: the program was made for these types. They take numbers.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "wasi_snapshot_preview1.fd_sync"]
        pub safe fn fd_sync(fd: i32) -> i32;
        #[link_name = "wasi_snapshot_preview1.fd_datasync"]
        pub safe fn fd_datasync(fd: i32) -> i32;
    }
}

/// Waits until the disk has everything that is written by now. No signal ends that, as on Linux. The errno, as Preview 1 returns it.
#[inline(never)]
pub fn errno_of_saving() -> i32 {
    errno_of(once_free_long(|| kernel::save_all(caller())).and_then(until_saved))
}
/// Asks the disk Worker for what the file at `fd` has, and waits until it is done.
#[inline(always)]
fn save(fd: i32) -> Here<u32> {
    let asked = once_free_long_here(|| crate::onward::on_file(fd, kernel::save(caller(), fd)))?;
    Some(asked.and_then(until_saved))
}
/// `ticket` is 0 when there was nothing to save.
#[inline(always)]
fn until_saved(ticket: u64) -> Result<u32, Failure> {
    if ticket == 0 {
        return Ok(0);
    }
    Tries::new(Handled::GoesOn).until_over(|_| kernel::saved(caller(), ticket as i32))
}
#[unsafe(export_name = "wasi_snapshot_preview1.fd_sync")]
pub extern "C" fn fd_sync(fd: i32) -> Done {
    turns(0);
    match save(fd) {
        Some(saved) => finish(Call::Save, 0, errno_of(saved)),
        None => elsewhere(Call::Save, 0, 0, || slow::fd_sync(fd)),
    }
}
#[unsafe(export_name = "wasi_snapshot_preview1.fd_datasync")]
pub extern "C" fn fd_datasync(fd: i32) -> Done {
    turns(0);
    match save(fd) {
        Some(saved) => finish(Call::SaveData, 0, errno_of(saved)),
        None => elsewhere(Call::SaveData, 0, 0, || slow::fd_datasync(fd)),
    }
}
/// Its result is an errno below 0.
#[unsafe(export_name = "runtime_fs.sync")]
pub extern "C" fn sync() -> Done {
    turns(0);
    finish(Call::SaveAll, 0, -errno_of_saving())
}
