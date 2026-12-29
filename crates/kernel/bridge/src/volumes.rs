//! `statfs` and `fstatfs`: the kind of file system that a file is on, and its room.
use crate::onward::through;
use crate::program::Span;
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::{errno_of, once_free, registers, with_path};
use abi::layout::{Errno, wire};

mod kernel {
    use abi::Answer;
    // SAFETY: the kernel's module offers a function with this type. It takes numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn fstatfs(caller: u32, fd: i32) -> Answer;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "runtime_fs.path_statfs"]
        pub safe fn path_statfs(
            directory: i32,
            flags: i32,
            path: u32,
            bytes: u32,
            out: u32,
            size: u32,
        ) -> i32;
        #[link_name = "runtime_fs.fd_statfs"]
        pub safe fn fd_statfs(fd: i32, out: u32, size: u32) -> i32;
    }
}

/// Where the program wants its `struct statfs`, which the kernel puts onto the stage.
#[inline(always)]
fn room_for(out: u32, size: u32) -> Result<Span, Errno> {
    const BYTES: u32 = 88;
    if size != BYTES {
        return Err(Errno::EINVAL);
    }
    Span::of(out, BYTES).ok_or(Errno::EFAULT)
}
#[unsafe(export_name = "runtime_fs.path_statfs")]
pub extern "C" fn path_statfs(
    directory: i32,
    flags: i32,
    path: u32,
    bytes: u32,
    out: u32,
    size: u32,
) -> Done {
    let room = match room_for(out, size) {
        Ok(room) => room,
        Err(errno) => {
            turns(bytes);
            return finish(Call::Room, bytes, errno as i32);
        }
    };
    through(
        Call::Room,
        path,
        bytes,
        0,
        |led, path| {
            let told = with_path(led, directory, path, |directory, path| {
                registers::statfs(directory, flags & wire::FOLLOW, path)
            });
            Some(errno_of(told?.map(|_| room.fill_from_stage())))
        },
        || slow::path_statfs(directory, flags, path, bytes, out, size),
    )
}
#[unsafe(export_name = "runtime_fs.fd_statfs")]
pub extern "C" fn fd_statfs(fd: i32, out: u32, size: u32) -> Done {
    const CALL: Call = Call::RoomOpen;
    turns(0);
    let out_there = match room_for(out, size) {
        Ok(out) => out,
        Err(errno) => return finish(CALL, 0, errno as i32),
    };
    match once_free(|| crate::onward::on_file(fd, || kernel::fstatfs(caller(), fd))) {
        Some(told) => finish(CALL, 0, errno_of(told.map(|_| out_there.fill_from_stage()))),
        None => elsewhere(CALL, 0, 0, || slow::fd_statfs(fd, out, size)),
    }
}
