//! `inotify_init1`, `inotify_add_watch` and `inotify_rm_watch`.
use crate::events::make;
use crate::program::{Path, bad_address};
use crate::starts::Starts;
use crate::turns::{Call, Done, caller, finish, turns};
use crate::{once_free, or_negative, or_no_answer, registers};
use abi::layout::FileKind;
use abi::start;

mod kernel {
    use abi::Answer;
    // SAFETY: the kernel's module offers this function with this type. It takes numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn stop_watching_file(caller: u32, fd: i32, number: i32) -> Answer;
    }
}

#[unsafe(export_name = "runtime_fs.inotify_init1")]
pub extern "C" fn inotify_init1(flags: i32) -> Done {
    make(Call::InotifyInit, FileKind::Inotify, 0, flags)
}
#[unsafe(export_name = "runtime_fs.inotify_add_watch")]
pub extern "C" fn inotify_add_watch(fd: i32, path: u32, bytes: u32, mask: i32) -> Done {
    turns(bytes);
    let added = Path::of(path, bytes).map_or_else(bad_address, |path| {
        or_no_answer(Starts::at(start::AT_CWD).find(|directory, _| {
            path.send();
            registers::watch_file(directory, fd, mask, path).result()
        }))
    });
    finish(Call::InotifyAddWatch, bytes, or_negative(added))
}
#[unsafe(export_name = "runtime_fs.inotify_rm_watch")]
pub extern "C" fn inotify_rm_watch(fd: i32, number: i32) -> Done {
    turns(0);
    let removed = once_free(|| kernel::stop_watching_file(caller(), fd, number));
    finish(Call::InotifyRmWatch, 0, or_negative(removed))
}
