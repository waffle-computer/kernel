//! What a file is, and what a program changes of it besides its names and bytes: `fstat`, `chmod`, `utimensat` and `access`.
use crate::onward::{Led, through};
use crate::paths::tell;
use crate::program::{Path, Span, bad_address};
use crate::registers::{self, Found};
use crate::starts::Starts;
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::{Here, errno_of, once_free, with_path};
use abi::layout::{Errno, may, store, wire};
use abi::{Answer, follow};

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
/// Asks what is at a descriptor, or at a path that starts there, and tells the program with the first `BYTES` of the fields.
#[inline(always)]
fn told<const BYTES: u32>(
    at: i32,
    out: u32,
    mut ask: impl FnMut(i32) -> (Answer, Found),
) -> Here<u32> {
    let Some(out) = Span::of(out, BYTES) else {
        return bad_address();
    };
    Starts::at(at).find(|at, _| {
        let (answer, found) = ask(at);
        let answer = answer.result();
        if answer.is_ok() {
            tell::<BYTES>(out, &found);
        }
        answer
    })
}
/// The same for a path, as the number that its program gets.
#[inline(always)]
pub fn told_of_path<const BYTES: u32>(
    mut led: Led,
    directory: i32,
    flags: i32,
    path: Path,
    out: u32,
) -> Option<i32> {
    let told = told::<BYTES>(directory, out, |directory| {
        registers::stat(directory, flags & wire::FOLLOW, led.first(path))
    });
    told.map(errno_of)
}
#[unsafe(export_name = "wasi_snapshot_preview1.path_filestat_get")]
pub extern "C" fn path_filestat_get(
    directory: i32,
    flags: i32,
    path: u32,
    bytes: u32,
    out: u32,
) -> Done {
    through(
        Call::StatShort,
        path,
        bytes,
        0,
        |led, path| told_of_path::<SHORT_STAT_BYTES>(led, directory, flags, path, out),
        || slow::path_filestat_get(directory, flags, path, bytes, out),
    )
}
#[unsafe(export_name = "wasi_snapshot_preview1.fd_filestat_get")]
pub extern "C" fn fd_filestat_get(fd: i32, out: u32) -> Done {
    const CALL: Call = Call::StatOpenShort;
    turns(0);
    // It has no path and so never waits for names. After a wait `fd` would be where a path began, which isn't a descriptor here.
    let answer = told::<SHORT_STAT_BYTES>(fd, out, |fd| {
        crate::onward::on_file(fd, || registers::fstat(fd))
    });
    match answer {
        Some(answer) => finish(CALL, 0, errno_of(answer)),
        None => elsewhere(CALL, 0, 0, || slow::fd_filestat_get(fd, out)),
    }
}
#[unsafe(export_name = "runtime_fs.fd_filestat_ext")]
pub extern "C" fn fd_filestat_ext(fd: i32, out: u32, size: u32) -> Done {
    const CALL: Call = Call::StatOpen;
    const BYTES: u32 = wire::STAT_BYTES as u32;
    turns(0);
    if size != BYTES {
        return finish(CALL, 0, Errno::EINVAL as i32);
    }
    let answer = told::<BYTES>(fd, out, |fd| {
        crate::onward::on_file(fd, || registers::fstat(fd))
    });
    match answer {
        Some(answer) => finish(CALL, 0, errno_of(answer)),
        None => elsewhere(CALL, 0, 0, || slow::fd_filestat_ext(fd, out, size)),
    }
}

// Modes

/// `bit` when the flags of a program say to follow a link at the end of the path.
#[inline(always)]
fn follow_bit(flags: i32, bit: i32) -> i32 {
    if flags & wire::FOLLOW != 0 { bit } else { 0 }
}
#[unsafe(export_name = "runtime_fs.path_filestat_set_mode")]
pub extern "C" fn path_filestat_set_mode(
    directory: i32,
    path: u32,
    bytes: u32,
    flags: i32,
    mode: i32,
) -> Done {
    let asked = mode & store::PERMISSIONS | follow_bit(flags, follow::WITH_MODE);
    through(
        Call::SetMode,
        path,
        bytes,
        0,
        |led, path| {
            let set = with_path(led, directory, path, |directory, path| {
                registers::chmod(directory, asked, path)
            });
            set.map(errno_of)
        },
        || slow::path_filestat_set_mode(directory, path, bytes, flags, mode),
    )
}
#[unsafe(export_name = "runtime_fs.fd_filestat_set_mode")]
pub extern "C" fn fd_filestat_set_mode(fd: i32, mode: i32) -> Done {
    const CALL: Call = Call::SetModeOpen;
    turns(0);
    match once_free(|| crate::onward::on_file(fd, || kernel::chmod_open(caller(), fd, mode))) {
        Some(set) => finish(CALL, 0, errno_of(set)),
        None => elsewhere(CALL, 0, 0, || slow::fd_filestat_set_mode(fd, mode)),
    }
}

// Times

#[unsafe(export_name = "wasi_snapshot_preview1.fd_filestat_set_times")]
pub extern "C" fn fd_filestat_set_times(fd: i32, accessed: i64, modified: i64, which: i32) -> Done {
    const CALL: Call = Call::SetTimesOpen;
    turns(0);
    let set = once_free(|| {
        crate::onward::on_file(fd, || {
            kernel::set_times(caller(), fd, which, accessed, modified)
        })
    });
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
    let follow = flags & wire::FOLLOW;
    through(
        Call::SetTimes,
        path,
        bytes,
        0,
        |led, path| {
            let set = with_path(led, directory, path, |directory, path| {
                registers::set_times_at(directory, follow, path, which, accessed, modified)
            });
            set.map(errno_of)
        },
        || slow::path_filestat_set_times(directory, flags, path, bytes, accessed, modified, which),
    )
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
    const ANY: i32 = may::READ | may::WRITE | may::SEARCH;
    // As on Linux, before the path is looked at.
    if (wanted & !ANY) | (flags & !wire::FOLLOW) != 0 {
        turns(bytes);
        return finish(CALL, bytes, Errno::EINVAL as i32);
    }
    let asked = wanted | follow_bit(flags, follow::WITH_RIGHTS);
    through(
        CALL,
        path,
        bytes,
        0,
        |led, path| {
            let may = with_path(led, directory, path, |directory, path| {
                registers::access(directory, asked, path)
            });
            may.map(errno_of)
        },
        || slow::path_access(directory, path, bytes, wanted, flags),
    )
}
