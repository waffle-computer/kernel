//! `fd_sync`, `fd_datasync` and `sync`.
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::waits::{Handled, Tries};
use crate::{Here, errno_of, once_free_long};
use abi::LongAnswer;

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
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "wasi_snapshot_preview1.fd_sync"]
        pub safe fn fd_sync(fd: i32) -> i32;
        #[link_name = "wasi_snapshot_preview1.fd_datasync"]
        pub safe fn fd_datasync(fd: i32) -> i32;
        #[link_name = "runtime_fs.sync"]
        pub safe fn sync() -> i32;
    }
}

/// Waits until the disk has everything that is written by now. No signal ends that, as on Linux. The errno, as Preview 1 returns it.
#[inline(never)]
pub fn errno_of_saving() -> i32 {
    // This never needs the import that was there before.
    save(|| kernel::save_all(caller())).map_or_else(|| core::arch::wasm32::unreachable(), errno_of)
}
/// Asks the disk Worker, and waits until it is done.
#[inline(always)]
fn save(ask: impl Fn() -> LongAnswer) -> Here<u32> {
    match once_free_long(ask)? {
        Ok(0) => Some(Ok(0)),
        Ok(ticket) => {
            Tries::new(Handled::GoesOn).until_over(|_| kernel::saved(caller(), ticket as i32))
        }
        Err(failure) => Some(Err(failure)),
    }
}
#[unsafe(export_name = "wasi_snapshot_preview1.fd_sync")]
pub extern "C" fn fd_sync(fd: i32) -> Done {
    turns(0);
    match save(|| crate::onward::on_file(fd, || kernel::save(caller(), fd))) {
        Some(saved) => finish(Call::Save, 0, errno_of(saved)),
        None => elsewhere(Call::Save, 0, 0, || slow::fd_sync(fd)),
    }
}
#[unsafe(export_name = "wasi_snapshot_preview1.fd_datasync")]
pub extern "C" fn fd_datasync(fd: i32) -> Done {
    turns(0);
    match save(|| crate::onward::on_file(fd, || kernel::save(caller(), fd))) {
        Some(saved) => finish(Call::SaveData, 0, errno_of(saved)),
        None => elsewhere(Call::SaveData, 0, 0, || slow::fd_datasync(fd)),
    }
}
/// Its result is an errno below 0.
#[unsafe(export_name = "runtime_fs.sync")]
pub extern "C" fn sync() -> Done {
    turns(0);
    match save(|| kernel::save_all(caller())) {
        Some(saved) => finish(Call::SaveAll, 0, -errno_of(saved)),
        None => elsewhere(Call::SaveAll, 0, 0, || slow::sync()),
    }
}
