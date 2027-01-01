//! `close`, `dup` and `fcntl`, and `umask`.
use crate::names::{and_reap, reap};
use crate::program::{Span, bad_address};
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::{errno_of, once_free, once_free_here, or_negative};
use abi::Failure;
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
/// For a file in a folder of the computer.
mod slow {
    // SAFETY: the program was made for this type. It takes numbers.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "wasi_snapshot_preview1.fd_fdstat_set_flags"]
        pub safe fn fd_fdstat_set_flags(fd: i32, flags: i32) -> i32;
    }
}

#[unsafe(export_name = "wasi_snapshot_preview1.fd_close")]
pub extern "C" fn fd_close(fd: i32) -> Done {
    turns(0);
    let closed = and_reap(once_free(|| kernel::close(caller(), fd)));
    finish(Call::Close, 0, errno_of(closed))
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
    let copy = once_free(|| kernel::dup(caller(), fd, 0, 0, 0));
    finish(Call::Dup, 0, or_negative(copy))
}
#[unsafe(export_name = "runtime_proc.fd_dup")]
pub extern "C" fn fd_dup(fd: i32, target: i32, flags: i32) -> Done {
    turns(0);
    finish(Call::DupTo, 0, or_negative(copy_to(fd, target, flags)))
}

#[inline(always)]
fn copy_to(fd: i32, target: i32, flags: i32) -> Result<u32, Failure> {
    let (exact, cloexec) = (flags & dup_flag::EXACT, flags & dup_flag::CLOEXEC);
    if flags != exact | cloexec {
        return Err(Errno::EINVAL.into());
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
        _ => Err(Errno::EINVAL.into()),
    };
    finish(Call::CloseWithExec, 0, or_negative(told))
}
#[unsafe(export_name = "wasi_snapshot_preview1.fd_fdstat_get")]
pub extern "C" fn fd_fdstat_get(fd: i32, out: u32) -> Done {
    finish(Call::FdStat, 0, errno_of(fdstat(fd, out)))
}
#[inline(always)]
fn fdstat(fd: i32, out: u32) -> Result<(), Failure> {
    /// The type and the flags, and then two sets of rights.
    const RECORD_BYTES: u32 = 24;
    const FLAGS: u32 = 16;
    turns(0);
    let found = once_free(|| kernel::fdstat(caller(), fd))?;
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
    Ok(())
}
#[unsafe(export_name = "wasi_snapshot_preview1.fd_fdstat_set_flags")]
pub extern "C" fn fd_fdstat_set_flags(fd: i32, flags: i32) -> Done {
    turns(0);
    match once_free_here(|| crate::onward::on_file(fd, kernel::set_flags(caller(), fd, flags))) {
        Some(set) => finish(Call::SetFlags, 0, errno_of(set)),
        None => elsewhere(Call::SetFlags, 0, 0, || {
            slow::fd_fdstat_set_flags(fd, flags)
        }),
    }
}
#[unsafe(export_name = "wasi_snapshot_preview1.fd_renumber")]
pub extern "C" fn fd_renumber(from: i32, to: i32) -> Done {
    turns(0);
    let moved = once_free(|| kernel::renumber(caller(), from, to));
    reap();
    finish(Call::Renumber, 0, errno_of(moved))
}
#[unsafe(export_name = "runtime_fs.umask")]
pub extern "C" fn umask(mask: u32, out: u32) -> Done {
    finish(Call::Umask, 0, errno_of(change_umask(mask, out)))
}
#[inline(always)]
fn change_umask(mask: u32, out: u32) -> Result<(), Failure> {
    const BYTES: u32 = size_of::<u32>() as u32;
    turns(0);
    let Some(out) = Span::of(out, BYTES) else {
        return bad_address();
    };
    let old = once_free(|| kernel::umask(caller(), mask))?;
    out.put_word::<0>(old);
    Ok(())
}
/// How a program will read or write a file. Nothing here can make use of that, but the program hears what is wrong.
#[unsafe(export_name = "wasi_snapshot_preview1.fd_advise")]
pub extern "C" fn fd_advise(fd: i32, _from: i64, length: i64, advice: u32) -> Done {
    turns(0);
    let told = once_free(|| kernel::advise(caller(), fd, length, advice));
    finish(Call::Advise, 0, errno_of(told))
}

// What the host has opened, for paths that start at the root

const ROOT: u8 = b'/';
const ROOT_BYTES: u32 = size_of_val(&ROOT) as u32;
/// What kind of thing the host has opened, which is always a directory, and how long its name is. A descriptor that the program was
/// given has no name and is of another kind. Preview 1 knows only directories, so that kind is our own, and a library has to look at
/// it. Those that do go on to the next number then.
#[unsafe(export_name = "wasi_snapshot_preview1.fd_prestat_get")]
pub extern "C" fn fd_prestat_get(fd: i32, out: u32) -> Done {
    const OF_DIRECTORY: u64 = 0;
    const OF_ANOTHER_KIND: u64 = 1;
    let told = name_bytes(fd).and_then(|bytes| {
        let kind = if bytes > 0 {
            OF_DIRECTORY
        } else {
            OF_ANOTHER_KIND
        };
        let out = Span::of(out, size_of::<u64>() as u32).ok_or(Errno::EFAULT)?;
        out.put_long::<0>(kind | u64::from(bytes) << u32::BITS);
        Ok(())
    });
    finish(Call::OfHost, 0, errno_of(told))
}
/// As much of the name as there is room for.
#[unsafe(export_name = "wasi_snapshot_preview1.fd_prestat_dir_name")]
pub extern "C" fn fd_prestat_dir_name(fd: i32, to: u32, room: u32) -> Done {
    let told = name_bytes(fd).and_then(|bytes| {
        let bytes = bytes.min(room);
        let to = Span::of(to, bytes).ok_or(Errno::EFAULT)?;
        if bytes > 0 {
            to.put_byte::<0>(u32::from(ROOT));
        }
        Ok(())
    });
    finish(Call::NameOfHost, 0, errno_of(told))
}
/// How long the name is under which the host has opened this. That is always the root's, and 0 for a descriptor before it that the
/// program was given.
#[inline(always)]
fn name_bytes(fd: i32) -> Result<u32, Failure> {
    turns(0);
    let is_of_host = once_free(|| kernel::is_of_host(caller(), fd))?;
    Ok(if is_of_host == 0 { 0 } else { ROOT_BYTES })
}
