//! `close`, `dup` and `fcntl`, and `umask`.
use crate::names::{and_reap, reap};
use crate::program::{Span, bad_address};
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::{Here, errno_of, once_free, or_negative};
use abi::fdstat::FdStat;
use abi::layout::{Errno, access, dup_flag};

mod kernel {
    use abi::Answer;
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn close(caller: u32, fd: i32) -> Answer;
        pub safe fn undo_open(caller: u32, fd: i32) -> Answer;
        pub safe fn dup(caller: u32, fd: i32, target: i32, exact: i32, cloexec: i32) -> Answer;
        pub safe fn closes_with_exec(caller: u32, fd: i32) -> Answer;
        pub safe fn close_with_exec(caller: u32, fd: i32, closes: i32) -> Answer;
        pub safe fn fdstat(caller: u32, fd: i32) -> Answer;
        pub safe fn set_flags(caller: u32, fd: i32, flags: i32) -> Answer;
        pub safe fn renumber(caller: u32, from: i32, to: i32) -> Answer;
        pub safe fn umask(caller: u32, mask: u32) -> Answer;
        pub safe fn advise(caller: u32, fd: i32, length: i64, advice: u32) -> Answer;
        pub safe fn is_of_host(caller: u32, fd: i32) -> Answer;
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
        #[link_name = "runtime_proc.fd_cloexec"]
        pub safe fn fd_cloexec(fd: i32, mode: i32) -> i32;
        #[link_name = "wasi_snapshot_preview1.fd_fdstat_get"]
        pub safe fn fd_fdstat_get(fd: i32, out: u32) -> i32;
        #[link_name = "wasi_snapshot_preview1.fd_fdstat_set_flags"]
        pub safe fn fd_fdstat_set_flags(fd: i32, flags: i32) -> i32;
        #[link_name = "wasi_snapshot_preview1.fd_renumber"]
        pub safe fn fd_renumber(from: i32, to: i32) -> i32;
        #[link_name = "runtime_fs.umask"]
        pub safe fn umask(mask: u32, out: u32) -> i32;
        #[link_name = "wasi_snapshot_preview1.fd_advise"]
        pub safe fn fd_advise(fd: i32, from: i64, length: i64, advice: u32) -> i32;
        #[link_name = "wasi_snapshot_preview1.fd_prestat_get"]
        pub safe fn fd_prestat_get(fd: i32, out: u32) -> i32;
        #[link_name = "wasi_snapshot_preview1.fd_prestat_dir_name"]
        pub safe fn fd_prestat_dir_name(fd: i32, to: u32, room: u32) -> i32;
    }
}

#[unsafe(export_name = "wasi_snapshot_preview1.fd_close")]
pub extern "C" fn fd_close(fd: i32) -> Done {
    turns(0);
    match and_reap(once_free(|| kernel::close(caller(), fd))) {
        Some(closed) => finish(Call::Close, 0, errno_of(closed)),
        None => elsewhere(Call::Close, 0, 0, || slow::fd_close(fd)),
    }
}
/// The `open` that has put its file there fails after all. While the thread still keeps that file, which closes with it.
#[cold]
#[inline(never)]
pub fn take_back(fd: i32) {
    let _ = once_free(|| kernel::undo_open(caller(), fd));
}
#[unsafe(export_name = "runtime_proc.dup")]
pub extern "C" fn dup_lowest(fd: i32) -> Done {
    turns(0);
    match once_free(|| kernel::dup(caller(), fd, 0, 0, 0)) {
        Some(copy) => finish(Call::Dup, 0, or_negative(copy)),
        None => elsewhere(Call::Dup, 0, 0, || slow::dup(fd)),
    }
}
#[unsafe(export_name = "runtime_proc.fd_dup")]
pub extern "C" fn fd_dup(fd: i32, target: i32, flags: i32) -> Done {
    turns(0);
    match copy_to(fd, target, flags) {
        Some(copy) => finish(Call::DupTo, 0, or_negative(copy)),
        None => elsewhere(Call::DupTo, 0, 0, || slow::fd_dup(fd, target, flags)),
    }
}

#[inline(always)]
fn copy_to(fd: i32, target: i32, flags: i32) -> Here<u32> {
    let (exact, cloexec) = (flags & dup_flag::EXACT, flags & dup_flag::CLOEXEC);
    if flags != exact | cloexec {
        return Some(Err(Errno::EINVAL.into()));
    }
    let copy = once_free(|| kernel::dup(caller(), fd, target, exact, cloexec));
    if exact != 0 {
        reap();
    }
    copy
}

/// `mode` 2 asks, 1 sets it and 0 takes it away.
#[unsafe(export_name = "runtime_proc.fd_cloexec")]
pub extern "C" fn fd_cloexec(fd: i32, mode: i32) -> Done {
    const TAKE_AWAY: i32 = 0;
    const SET: i32 = 1;
    const ASK: i32 = 2;
    turns(0);
    let told = match mode {
        ASK => once_free(|| kernel::closes_with_exec(caller(), fd)),
        TAKE_AWAY | SET => once_free(|| kernel::close_with_exec(caller(), fd, mode)),
        _ => Some(Err(Errno::EINVAL.into())),
    };
    match told {
        Some(told) => finish(Call::CloseWithExec, 0, or_negative(told)),
        None => elsewhere(Call::CloseWithExec, 0, 0, || slow::fd_cloexec(fd, mode)),
    }
}
#[unsafe(export_name = "wasi_snapshot_preview1.fd_fdstat_get")]
pub extern "C" fn fd_fdstat_get(fd: i32, out: u32) -> Done {
    match fdstat(fd, out) {
        Some(told) => finish(Call::FdStat, 0, errno_of(told)),
        None => elsewhere(Call::FdStat, 0, 0, || slow::fd_fdstat_get(fd, out)),
    }
}
#[inline(always)]
fn fdstat(fd: i32, out: u32) -> Here<()> {
    /// The type and the flags, and then two sets of rights.
    const RECORD_BYTES: u32 = 24;
    const FLAGS: u32 = 16;
    turns(0);
    let found = match once_free(|| kernel::fdstat(caller(), fd))? {
        Ok(found) => found,
        Err(failure) => return Some(Err(failure)),
    };
    let Some(out) = Span::of(out, RECORD_BYTES) else {
        return bad_address();
    };
    let found = FdStat::from_small(found);
    // What another program may do with it that inherits it: everything.
    let inheriting = FdStat {
        access: access::READ | access::WRITE,
        has_position: true,
        ..found
    };
    out.put_long::<0>((found.kind | found.flags << FLAGS) as u64);
    out.put_long::<8>(found.rights() as u64);
    out.put_long::<16>(inheriting.rights() as u64);
    Some(Ok(()))
}
#[unsafe(export_name = "wasi_snapshot_preview1.fd_fdstat_set_flags")]
pub extern "C" fn fd_fdstat_set_flags(fd: i32, flags: i32) -> Done {
    turns(0);
    match once_free(|| crate::onward::on_file(fd, kernel::set_flags(caller(), fd, flags))) {
        Some(set) => finish(Call::SetFlags, 0, errno_of(set)),
        None => elsewhere(Call::SetFlags, 0, 0, || {
            slow::fd_fdstat_set_flags(fd, flags)
        }),
    }
}
#[unsafe(export_name = "wasi_snapshot_preview1.fd_renumber")]
pub extern "C" fn fd_renumber(from: i32, to: i32) -> Done {
    turns(0);
    match once_free(|| kernel::renumber(caller(), from, to)) {
        Some(moved) => {
            reap();
            finish(Call::Renumber, 0, errno_of(moved))
        }
        None => elsewhere(Call::Renumber, 0, 0, || slow::fd_renumber(from, to)),
    }
}
#[unsafe(export_name = "runtime_fs.umask")]
pub extern "C" fn umask(mask: u32, out: u32) -> Done {
    match change_umask(mask, out) {
        Some(changed) => finish(Call::Umask, 0, errno_of(changed)),
        None => elsewhere(Call::Umask, 0, 0, || slow::umask(mask, out)),
    }
}
#[inline(always)]
fn change_umask(mask: u32, out: u32) -> Here<()> {
    const BYTES: u32 = size_of::<u32>() as u32;
    turns(0);
    let Some(out) = Span::of(out, BYTES) else {
        return bad_address();
    };
    let old = once_free(|| kernel::umask(caller(), mask))?;
    Some(old.map(|old| out.put_word::<0>(old)))
}
/// How a program will read or write a file. Nothing here can make use of that, but the program hears what is wrong.
#[unsafe(export_name = "wasi_snapshot_preview1.fd_advise")]
pub extern "C" fn fd_advise(fd: i32, from: i64, length: i64, advice: u32) -> Done {
    turns(0);
    match once_free(|| kernel::advise(caller(), fd, length, advice)) {
        Some(told) => finish(Call::Advise, 0, errno_of(told)),
        None => elsewhere(Call::Advise, 0, 0, || {
            slow::fd_advise(fd, from, length, advice)
        }),
    }
}

// What the host has opened, for paths that start at the root

const ROOT: u8 = b'/';
const ROOT_BYTES: u32 = size_of_val(&ROOT) as u32;
/// What kind of thing the host has opened, which is always a directory, and how long its name is.
#[unsafe(export_name = "wasi_snapshot_preview1.fd_prestat_get")]
pub extern "C" fn fd_prestat_get(fd: i32, out: u32) -> Done {
    const OF_DIRECTORY: u64 = 0;
    match told_of_host(fd, out, size_of::<u64>() as u32) {
        Some(told) => {
            let told = told
                .map(|out| out.put_long::<0>(OF_DIRECTORY | u64::from(ROOT_BYTES) << u32::BITS));
            finish(Call::OfHost, 0, errno_of(told))
        }
        None => elsewhere(Call::OfHost, 0, 0, || slow::fd_prestat_get(fd, out)),
    }
}
/// As much of the name as there is room for.
#[unsafe(export_name = "wasi_snapshot_preview1.fd_prestat_dir_name")]
pub extern "C" fn fd_prestat_dir_name(fd: i32, to: u32, room: u32) -> Done {
    let bytes = room.min(ROOT_BYTES);
    match told_of_host(fd, to, bytes) {
        Some(told) => {
            let told = told.map(|to| {
                if bytes > 0 {
                    to.put_byte::<0>(u32::from(ROOT));
                }
            });
            finish(Call::NameOfHost, 0, errno_of(told))
        }
        None => elsewhere(Call::NameOfHost, 0, 0, || {
            slow::fd_prestat_dir_name(fd, to, room)
        }),
    }
}
/// Where the answer goes, when the host has opened this. Its name is the root's.
#[inline(always)]
fn told_of_host(fd: i32, out: u32, bytes: u32) -> Here<Span> {
    turns(0);
    let is_of_host = once_free(|| kernel::is_of_host(caller(), fd))?;
    Some(is_of_host.and_then(|_| Span::of(out, bytes).ok_or(Errno::EFAULT.into())))
}
