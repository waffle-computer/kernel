//! `fd_readdir` and `path_readlink`.
use crate::onward::{Led, through};
use crate::program::{Path, Span, bad_address};
use crate::registers;
use crate::starts::Starts;
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::{Here, errno_of};
use abi::layout::Errno;

mod kernel {
    use abi::LongAnswer;
    // SAFETY: the kernel's module offers a function with this type. It takes numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn list(caller: u32, fd: i32, cookie: i64, room: u32) -> LongAnswer;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "wasi_snapshot_preview1.fd_readdir"]
        pub safe fn fd_readdir(fd: i32, to: u32, room: u32, cookie: i64, out: u32) -> i32;
        #[link_name = "wasi_snapshot_preview1.path_readlink"]
        pub safe fn path_readlink(
            directory: i32,
            path: u32,
            bytes: u32,
            to: u32,
            room: u32,
            out: u32,
        ) -> i32;
    }
}
const COUNT_BYTES: u32 = size_of::<u32>() as u32;

#[unsafe(export_name = "wasi_snapshot_preview1.fd_readdir")]
pub extern "C" fn fd_readdir(fd: i32, to: u32, room: u32, cookie: i64, out: u32) -> Done {
    const CALL: Call = Call::List;
    match list(fd, to, room, cookie, out) {
        Some(Ok(bytes)) => finish(CALL, bytes, errno_of(Ok(()))),
        Some(Err(failure)) => finish(CALL, 0, failure.number()),
        None => elsewhere(CALL, 0, 0, || slow::fd_readdir(fd, to, room, cookie, out)),
    }
}
/// How many bytes there were. A long list has several steps. A name that goes away between two of them is in none, and one that comes
/// is at the end, as with several calls.
#[inline(always)]
fn list(fd: i32, to: u32, room: u32, mut cookie: i64, out: u32) -> Here<u32> {
    turns(0);
    let (Some(mut left), Some(out)) = (Span::of(to, room), Span::of(out, COUNT_BYTES)) else {
        return bad_address();
    };
    let mut done = 0;
    let mut starts = Starts::at(fd);
    loop {
        let listed =
            starts.find(|fd, _| kernel::list(caller(), fd, cookie, room - done).result())?;
        let (next, bytes) = match listed {
            Ok(listed) => ((listed >> u32::BITS) as i64, listed as u32),
            // The program has the names before that.
            Err(_) if done > 0 => (0, 0),
            Err(failure) => return Some(Err(failure)),
        };
        left.fill_next(bytes);
        done += bytes;
        if next == 0 || bytes == 0 {
            break;
        }
        cookie = next;
    }
    out.put_word::<0>(done);
    Some(Ok(done))
}

#[unsafe(export_name = "wasi_snapshot_preview1.path_readlink")]
pub extern "C" fn path_readlink(
    directory: i32,
    path: u32,
    bytes: u32,
    to: u32,
    room: u32,
    out: u32,
) -> Done {
    through(
        Call::ReadLink,
        path,
        bytes,
        0,
        |led| read_link(led, directory, path, bytes, to, room, out).map(errno_of),
        || slow::path_readlink(directory, path, bytes, to, room, out),
    )
}
/// What there is no room for is left out, and the program learns only how much it has. Linux looks at nothing else when there is no
/// room at all.
#[inline(always)]
fn read_link(
    mut led: Led,
    directory: i32,
    path: u32,
    bytes: u32,
    to: u32,
    room: u32,
    out: u32,
) -> Here<()> {
    turns(bytes);
    if room == 0 {
        return Some(Err(Errno::EINVAL.into()));
    }
    let Some(path) = Path::of(path, bytes) else {
        return bad_address();
    };
    let read = Starts::at(directory)
        .find(|directory, _| registers::readlink(directory, 0, led.first(path)).result())?;
    let count = match read {
        Ok(text) => text.min(room),
        Err(failure) => return Some(Err(failure)),
    };
    let (Some(mut to), Some(out)) = (Span::of(to, room), Span::of(out, COUNT_BYTES)) else {
        return Some(Err(Errno::EFAULT.into()));
    };
    to.fill_next(count);
    out.put_word::<0>(count);
    Some(Ok(()))
}
