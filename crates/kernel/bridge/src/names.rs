//! Calls that change names: `mkdir`, `mkfifo`, `symlink`, `link`, `rename`, `unlink` and `rmdir`.
use crate::onward::{Led, through};
use crate::program::{Path, Span, bad_address};
use crate::registers;
use crate::starts::Starts;
use crate::turns::{Call, Done, caller, finish, turns};
use crate::{Here, errno_of, host, with_path};
use abi::layout::{Errno, wire};
use abi::{Answer, MAKE_FIFO, RefusalOf};

mod kernel {
    use abi::Answer;
    // SAFETY: the kernel's module offers a function with this type. It takes a number.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn reap(caller: u32) -> Answer;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "wasi_snapshot_preview1.path_create_directory"]
        pub safe fn path_create_directory(directory: i32, path: u32, bytes: u32) -> i32;
        #[link_name = "runtime_fs.path_create_directory_mode"]
        pub safe fn path_create_directory_mode(
            directory: i32,
            path: u32,
            bytes: u32,
            mode: i32,
        ) -> i32;
        #[link_name = "runtime_fs.path_mkfifo"]
        pub safe fn path_mkfifo(directory: i32, path: u32, bytes: u32, mode: i32) -> i32;
        #[link_name = "wasi_snapshot_preview1.path_symlink"]
        pub safe fn path_symlink(
            text: u32,
            text_bytes: u32,
            directory: i32,
            path: u32,
            bytes: u32,
        ) -> i32;
        #[link_name = "wasi_snapshot_preview1.path_link"]
        pub safe fn path_link(
            from: i32,
            flags: i32,
            path: u32,
            bytes: u32,
            to: i32,
            other: u32,
            other_bytes: u32,
        ) -> i32;
        #[link_name = "wasi_snapshot_preview1.path_rename"]
        pub safe fn path_rename(
            from: i32,
            path: u32,
            bytes: u32,
            to: i32,
            other: u32,
            other_bytes: u32,
        ) -> i32;
        #[link_name = "wasi_snapshot_preview1.path_unlink_file"]
        pub safe fn path_unlink_file(directory: i32, path: u32, bytes: u32) -> i32;
        #[link_name = "wasi_snapshot_preview1.path_remove_directory"]
        pub safe fn path_remove_directory(directory: i32, path: u32, bytes: u32) -> i32;
    }
}

/// A call with two, or with a path and a text.
#[inline(always)]
fn with_both(
    mut led: Led,
    mut starts: Starts,
    path: u32,
    bytes: u32,
    other: u32,
    other_bytes: u32,
    call: impl Fn(i32, Path, i32, Path) -> Answer,
) -> Here<u32> {
    turns(bytes.saturating_add(other_bytes));
    let (Some(path), Some(other)) = (Path::of(path, bytes), Path::of(other, other_bytes)) else {
        return bad_address();
    };
    starts.find(|from, to| {
        let (path, other) = (led.first(path), led.second(other));
        call(from, path, to, other).result()
    })
}
/// Frees what the change has left. It is over by then, whatever happens here.
#[inline(always)]
pub fn and_reap(changed: Here<u32>) -> Here<u32> {
    const NOTHING: u32 = 0;
    let changed = changed?;
    if changed.is_ok_and(|left| left != NOTHING) {
        reap();
    }
    Some(changed)
}
/// The same after a call that doesn't say whether it has left something. The kernel sees without the lock when there is nothing.
#[inline(never)]
pub fn reap() {
    loop {
        match kernel::reap(caller()).result() {
            Ok(1..) => {}
            // The page may not wait, and would make its call again after that. Whoever comes here next goes on with this.
            Err(RefusalOf::Busy) if host::may_sleep() => host::wait_for_lock(),
            _ => return,
        }
    }
}

/// `path_create_directory` has no mode. Nobody else may use what it makes.
const PRIVATE: i32 = 0o700;
#[unsafe(export_name = "wasi_snapshot_preview1.path_create_directory")]
pub extern "C" fn path_create_directory(directory: i32, path: u32, bytes: u32) -> Done {
    through(
        Call::MakeDirectoryPrivately,
        path,
        bytes,
        0,
        |led| {
            let made = with_path(led, directory, path, bytes, |directory, path| {
                registers::mknod(directory, PRIVATE, path)
            });
            made.map(errno_of)
        },
        || slow::path_create_directory(directory, path, bytes),
    )
}
#[unsafe(export_name = "runtime_fs.path_create_directory_mode")]
pub extern "C" fn path_create_directory_mode(
    directory: i32,
    path: u32,
    bytes: u32,
    mode: i32,
) -> Done {
    let mode_only = mode & !(MAKE_FIFO as i32);
    through(
        Call::MakeDirectory,
        path,
        bytes,
        0,
        |led| {
            let made = with_path(led, directory, path, bytes, |directory, path| {
                registers::mknod(directory, mode_only, path)
            });
            made.map(errno_of)
        },
        || slow::path_create_directory_mode(directory, path, bytes, mode),
    )
}
#[unsafe(export_name = "runtime_fs.path_mkfifo")]
pub extern "C" fn path_mkfifo(directory: i32, path: u32, bytes: u32, mode: i32) -> Done {
    through(
        Call::MakeFifo,
        path,
        bytes,
        0,
        |led| {
            let made = with_path(led, directory, path, bytes, |directory, path| {
                registers::mknod(directory, mode | MAKE_FIFO as i32, path)
            });
            made.map(errno_of)
        },
        || slow::path_mkfifo(directory, path, bytes, mode),
    )
}
#[unsafe(export_name = "wasi_snapshot_preview1.path_symlink")]
pub extern "C" fn path_symlink(
    text: u32,
    text_bytes: u32,
    directory: i32,
    path: u32,
    bytes: u32,
) -> Done {
    if Span::of(text, text_bytes).is_none() {
        turns(0);
        return finish(Call::Symlink, 0, Errno::EFAULT as i32);
    }
    through(
        Call::Symlink,
        path,
        bytes,
        text_bytes,
        |led| {
            let made = with_both(
                led,
                Starts::at(directory),
                path,
                bytes,
                text,
                text_bytes,
                |directory, path, _, text| registers::symlink(directory, path, 0, text),
            );
            made.map(errno_of)
        },
        || slow::path_symlink(text, text_bytes, directory, path, bytes),
    )
}
#[unsafe(export_name = "wasi_snapshot_preview1.path_link")]
pub extern "C" fn path_link(
    from: i32,
    flags: i32,
    path: u32,
    bytes: u32,
    to: i32,
    other: u32,
    other_bytes: u32,
) -> Done {
    through(
        Call::Link,
        path,
        bytes,
        other_bytes,
        |led| {
            let linked = with_both(
                led,
                Starts::of_two(from, to),
                path,
                bytes,
                other,
                other_bytes,
                |from, path, to, other| {
                    registers::link(flags & wire::FOLLOW, from, path, to, other)
                },
            );
            linked.map(errno_of)
        },
        || slow::path_link(from, flags, path, bytes, to, other, other_bytes),
    )
}
#[unsafe(export_name = "wasi_snapshot_preview1.path_rename")]
pub extern "C" fn path_rename(
    from: i32,
    path: u32,
    bytes: u32,
    to: i32,
    other: u32,
    other_bytes: u32,
) -> Done {
    through(
        Call::Rename,
        path,
        bytes,
        other_bytes,
        |led| {
            let starts = Starts::of_two(from, to);
            let moved = with_both(
                led,
                starts,
                path,
                bytes,
                other,
                other_bytes,
                registers::rename,
            );
            and_reap(moved).map(errno_of)
        },
        || slow::path_rename(from, path, bytes, to, other, other_bytes),
    )
}
#[unsafe(export_name = "wasi_snapshot_preview1.path_unlink_file")]
pub extern "C" fn path_unlink_file(directory: i32, path: u32, bytes: u32) -> Done {
    through(
        Call::Unlink,
        path,
        bytes,
        0,
        |led| {
            let removed = with_path(led, directory, path, bytes, |directory, path| {
                registers::remove(directory, 0, path)
            });
            and_reap(removed).map(errno_of)
        },
        || slow::path_unlink_file(directory, path, bytes),
    )
}
#[unsafe(export_name = "wasi_snapshot_preview1.path_remove_directory")]
pub extern "C" fn path_remove_directory(directory: i32, path: u32, bytes: u32) -> Done {
    through(
        Call::RemoveDirectory,
        path,
        bytes,
        0,
        |led| {
            let removed = with_path(led, directory, path, bytes, |directory, path| {
                registers::remove(directory, 1, path)
            });
            and_reap(removed).map(errno_of)
        },
        || slow::path_remove_directory(directory, path, bytes),
    )
}
