//! What a file is, and what a program changes of it besides its names and bytes: `fstat`, `chmod`, `utimensat` and `access`.
use crate::paths::tell;
use crate::program::{Path, Span};
use crate::registers::{self, Found};
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::{Here, errno_of, once_free, with_path};
use abi::Answer;
use abi::layout::{Errno, store, wire};

mod kernel {
    use abi::Answer;
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn chmod_open(caller: u32, fd: i32, mode: i32) -> Answer;
        pub safe fn set_times(
            caller: u32,
            fd: i32,
            which: i32,
            accessed: i64,
            modified: i64,
        ) -> Answer;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "wasi_snapshot_preview1.path_filestat_get"]
        pub safe fn path_filestat_get(
            directory: i32,
            flags: i32,
            path: u32,
            bytes: u32,
            out: u32,
        ) -> i32;
        #[link_name = "wasi_snapshot_preview1.fd_filestat_get"]
        pub safe fn fd_filestat_get(fd: i32, out: u32) -> i32;
        #[link_name = "runtime_fs.fd_filestat_ext"]
        pub safe fn fd_filestat_ext(fd: i32, out: u32, size: u32) -> i32;
        #[link_name = "runtime_fs.path_filestat_set_mode"]
        pub safe fn path_filestat_set_mode(
            directory: i32,
            path: u32,
            bytes: u32,
            flags: i32,
            mode: i32,
        ) -> i32;
        #[link_name = "runtime_fs.fd_filestat_set_mode"]
        pub safe fn fd_filestat_set_mode(fd: i32, mode: i32) -> i32;
        #[link_name = "wasi_snapshot_preview1.fd_filestat_set_times"]
        pub safe fn fd_filestat_set_times(fd: i32, accessed: i64, modified: i64, which: i32)
        -> i32;
        #[link_name = "wasi_snapshot_preview1.path_filestat_set_times"]
        pub safe fn path_filestat_set_times(
            directory: i32,
            flags: i32,
            path: u32,
            bytes: u32,
            accessed: i64,
            modified: i64,
            which: i32,
        ) -> i32;
        #[link_name = "runtime_fs.path_access"]
        pub safe fn path_access(
            directory: i32,
            path: u32,
            bytes: u32,
            wanted: i32,
            flags: i32,
        ) -> i32;
    }
}

// What a file is

/// The fields that Preview 1 has are the first ones of Waffle's.
const SHORT_STAT_BYTES: u32 = 64;
/// Asks, and tells the program with the first `BYTES` of the fields.
#[inline(always)]
fn told<const BYTES: u32>(out: u32, ask: impl Fn() -> (Answer, Found)) -> Here<u32> {
    let out = Span::of(out, BYTES)?;
    once_free(|| {
        let (answer, found) = ask();
        if answer.result().is_ok() {
            tell::<BYTES>(out, &found);
        }
        answer
    })
}
#[unsafe(export_name = "wasi_snapshot_preview1.path_filestat_get")]
pub extern "C" fn path_filestat_get(
    directory: i32,
    flags: i32,
    path: u32,
    bytes: u32,
    out: u32,
) -> Done {
    const CALL: Call = Call::StatShort;
    let answer = turns(bytes)
        .and_then(|()| Path::of(path, bytes))
        .and_then(|path| {
            told::<SHORT_STAT_BYTES>(out, || {
                path.send();
                registers::stat(directory, flags & wire::FOLLOW, path)
            })
        });
    match answer {
        Some(answer) => finish(CALL, bytes, errno_of(answer)),
        None => elsewhere(CALL, path, bytes, || {
            slow::path_filestat_get(directory, flags, path, bytes, out)
        }),
    }
}
#[unsafe(export_name = "wasi_snapshot_preview1.fd_filestat_get")]
pub extern "C" fn fd_filestat_get(fd: i32, out: u32) -> Done {
    const CALL: Call = Call::StatOpenShort;
    let answer = turns(0).and_then(|()| told::<SHORT_STAT_BYTES>(out, || registers::fstat(fd)));
    match answer {
        Some(answer) => finish(CALL, 0, errno_of(answer)),
        None => elsewhere(CALL, 0, 0, || slow::fd_filestat_get(fd, out)),
    }
}
#[unsafe(export_name = "runtime_fs.fd_filestat_ext")]
pub extern "C" fn fd_filestat_ext(fd: i32, out: u32, size: u32) -> Done {
    const CALL: Call = Call::StatOpen;
    const BYTES: u32 = wire::STAT_BYTES as u32;
    if size != BYTES {
        return finish(CALL, 0, Errno::EINVAL as i32);
    }
    let answer = turns(0).and_then(|()| told::<BYTES>(out, || registers::fstat(fd)));
    match answer {
        Some(answer) => finish(CALL, 0, errno_of(answer)),
        None => elsewhere(CALL, 0, 0, || slow::fd_filestat_ext(fd, out, size)),
    }
}

// Modes

#[unsafe(export_name = "runtime_fs.path_filestat_set_mode")]
pub extern "C" fn path_filestat_set_mode(
    directory: i32,
    path: u32,
    bytes: u32,
    flags: i32,
    mode: i32,
) -> Done {
    const CALL: Call = Call::SetMode;
    /// It goes above the permissions.
    const FOLLOW_SHIFT: i32 = 12;
    const _: () = assert!(store::PERMISSIONS >> FOLLOW_SHIFT == 0);
    let asked = mode & store::PERMISSIONS | (flags & wire::FOLLOW) << FOLLOW_SHIFT;
    match with_path(path, bytes, |path| registers::chmod(directory, asked, path)) {
        Some(set) => finish(CALL, bytes, errno_of(set)),
        None => elsewhere(CALL, path, bytes, || {
            slow::path_filestat_set_mode(directory, path, bytes, flags, mode)
        }),
    }
}
#[unsafe(export_name = "runtime_fs.fd_filestat_set_mode")]
pub extern "C" fn fd_filestat_set_mode(fd: i32, mode: i32) -> Done {
    const CALL: Call = Call::SetModeOpen;
    match turns(0).and_then(|()| once_free(|| kernel::chmod_open(caller(), fd, mode))) {
        Some(set) => finish(CALL, 0, errno_of(set)),
        None => elsewhere(CALL, 0, 0, || slow::fd_filestat_set_mode(fd, mode)),
    }
}

// Times

#[unsafe(export_name = "wasi_snapshot_preview1.fd_filestat_set_times")]
pub extern "C" fn fd_filestat_set_times(fd: i32, accessed: i64, modified: i64, which: i32) -> Done {
    const CALL: Call = Call::SetTimesOpen;
    let set = turns(0)
        .and_then(|()| once_free(|| kernel::set_times(caller(), fd, which, accessed, modified)));
    match set {
        Some(set) => finish(CALL, 0, errno_of(set)),
        None => elsewhere(CALL, 0, 0, || {
            slow::fd_filestat_set_times(fd, accessed, modified, which)
        }),
    }
}
#[unsafe(export_name = "wasi_snapshot_preview1.path_filestat_set_times")]
pub extern "C" fn path_filestat_set_times(
    directory: i32,
    flags: i32,
    path: u32,
    bytes: u32,
    accessed: i64,
    modified: i64,
    which: i32,
) -> Done {
    const CALL: Call = Call::SetTimes;
    let follow = flags & wire::FOLLOW;
    let set = with_path(path, bytes, |path| {
        registers::set_times_at(directory, follow, path, which, accessed, modified)
    });
    match set {
        Some(set) => finish(CALL, bytes, errno_of(set)),
        None => elsewhere(CALL, path, bytes, || {
            slow::path_filestat_set_times(directory, flags, path, bytes, accessed, modified, which)
        }),
    }
}

// Whether the program may use a file

#[unsafe(export_name = "runtime_fs.path_access")]
pub extern "C" fn path_access(
    directory: i32,
    path: u32,
    bytes: u32,
    wanted: i32,
    flags: i32,
) -> Done {
    const CALL: Call = Call::Access;
    /// To read, to write and to run it. `FOLLOW` goes above them.
    const ANY: i32 = 7;
    const FOLLOW_SHIFT: i32 = 3;
    let asked = wanted & ANY | (flags & wire::FOLLOW) << FOLLOW_SHIFT;
    match with_path(path, bytes, |path| {
        registers::access(directory, asked, path)
    }) {
        Some(may) => finish(CALL, bytes, errno_of(may)),
        None => elsewhere(CALL, path, bytes, || {
            slow::path_access(directory, path, bytes, wanted, flags)
        }),
    }
}
