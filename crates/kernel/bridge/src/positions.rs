//! Where a file is read and written next, and how long it is: `fd_seek`, `fd_tell`, `fd_filestat_set_size` and `path_truncate`.
use crate::homes::Reached;
use crate::names::reap;
use crate::onward::{Led, through};
use crate::program::{Path, Span, bad_address};
use crate::resizes::Cut;
use crate::starts::Starts;
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::waits::{Handled, Tried, Tries, let_go_of_files};
use crate::{Here, descriptors, errno_of, homes, once_free_long, registers, resizes};
use abi::MORE;
use abi::layout::{Whence, step, wire};

mod kernel {
    use abi::{LongAnswer, Reply};
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn seek(caller: u32, fd: i32, offset: i64, whence: i32) -> LongAnswer;
        pub safe fn truncate(caller: u32, fd: i32, size: i64, how: u32) -> Reply;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "wasi_snapshot_preview1.fd_seek"]
        pub safe fn fd_seek(fd: i32, offset: i64, whence: i32, out: u32) -> i32;
        #[link_name = "wasi_snapshot_preview1.fd_tell"]
        pub safe fn fd_tell(fd: i32, out: u32) -> i32;
        #[link_name = "wasi_snapshot_preview1.fd_filestat_set_size"]
        pub safe fn fd_filestat_set_size(fd: i32, size: i64) -> i32;
        #[link_name = "runtime_fs.path_truncate"]
        pub safe fn path_truncate(directory: i32, path: u32, bytes: u32, size: i64) -> i32;
    }
}

#[inline(always)]
fn seek(fd: i32, offset: i64, whence: i32, out: u32) -> Here<()> {
    turns(0);
    let Some(out) = Span::of(out, size_of::<u64>() as u32) else {
        return bad_address();
    };
    let position =
        once_free_long(|| crate::onward::on_file(fd, kernel::seek(caller(), fd, offset, whence)))?;
    Some(position.map(|position| out.put_long::<0>(position)))
}
#[unsafe(export_name = "wasi_snapshot_preview1.fd_seek")]
pub extern "C" fn fd_seek(fd: i32, offset: i64, whence: i32, out: u32) -> Done {
    match seek(fd, offset, whence, out) {
        Some(moved) => finish(Call::Seek, 0, errno_of(moved)),
        None => elsewhere(Call::Seek, 0, 0, || slow::fd_seek(fd, offset, whence, out)),
    }
}
#[unsafe(export_name = "wasi_snapshot_preview1.fd_tell")]
pub extern "C" fn fd_tell(fd: i32, out: u32) -> Done {
    match seek(fd, 0, Whence::Cur as i32, out) {
        Some(told) => finish(Call::Tell, 0, errno_of(told)),
        None => elsewhere(Call::Tell, 0, 0, || slow::fd_tell(fd, out)),
    }
}

#[unsafe(export_name = "wasi_snapshot_preview1.fd_filestat_set_size")]
pub extern "C" fn fd_filestat_set_size(fd: i32, size: i64) -> Done {
    const CALL: Call = Call::SetSizeOpen;
    turns(0);
    match resize_open(fd, size) {
        Some(resized) => finish(CALL, 0, errno_of(resized)),
        None => elsewhere(CALL, 0, 0, || slow::fd_filestat_set_size(fd, size)),
    }
}
#[inline(always)]
fn resize_open(fd: i32, size: i64) -> Here<()> {
    let mut tries = Tries::new(Handled::GoesOn).saying(step::MORE);
    let resized = cut(&mut tries, fd, size);
    if resized.is_none() {
        tries.hand_over(0, fd);
    }
    resized
}
/// Goes on with a long file that `O_TRUNC` has begun to empty. The first step was allowed to, so only the disk or a part that is mapped
/// can stop the others. The errno, or 0. After an errno the program gets no descriptor.
#[inline(never)]
pub fn errno_of_emptying(fd: i32) -> i32 {
    let mut tries = Tries::new(Handled::GoesOn).saying(step::MORE);
    tries.goes_on(0);
    match cut(&mut tries, fd, 0) {
        Some(Err(failure)) => {
            // The thread lets go of the file with `tries`, and nobody could say then what it has opened.
            descriptors::take_back(fd);
            failure.number()
        }
        Some(Ok(())) => wire::SUCCESS,
        // Another thread has put something else there, which is no file to empty.
        None => wire::SUCCESS,
    }
}
/// Gives an open file another size, in as many steps as it takes.
#[inline(always)]
fn cut(tries: &mut Tries, fd: i32, size: i64) -> Here<()> {
    loop {
        let how = tries.how();
        let reply = homes::changing(how, || kernel::truncate(caller(), fd, size, how));
        match tries.after(crate::onward::on_file(fd, reply)) {
            // It moves no bytes.
            Tried::Done(MORE) => match resizes::cut(fd) {
                Cut::Long => tries.goes_on(0),
                Cut::Anew => {}
                Cut::Over(cut) => return Some(cut),
            },
            Tried::Done(_) => return Some(Ok(())),
            Tried::Again => {}
            Tried::Failed(failure) => return Some(Err(failure)),
            Tried::NotHere => return None,
        }
    }
}
#[unsafe(export_name = "runtime_fs.path_truncate")]
pub extern "C" fn path_truncate(directory: i32, path: u32, bytes: u32, size: i64) -> Done {
    let reached = Reached::nothing();
    through(
        Call::SetSize,
        path,
        bytes,
        0,
        |led, path| resize(led, &reached, directory, path, size).map(errno_of),
        || slow::path_truncate(directory, path, bytes, size),
    )
}
/// A long file takes several steps. The kernel keeps the file until the last one, because the path may lead to another one by then.
#[inline(always)]
fn resize(mut led: Led, reached: &Reached, directory: i32, path: Path, size: i64) -> Here<()> {
    let mut starts = Starts::at(directory);
    let (mut is_later, mut has_waited) = (false, false);
    let resized = loop {
        let left = starts.find_to_change(|directory, _| {
            homes::changing_at(&mut led, reached, path, |path| {
                registers::truncate_at(directory, size, is_later, path)
            })
            .result()
        })?;
        match left {
            Ok(MORE) => {
                let cut = resizes::cut(resizes::KEPT_BY_PATH);
                has_waited |= !matches!(cut, Cut::Long);
                is_later = !matches!(cut, Cut::Anew);
                if let Cut::Over(cut) = cut {
                    break cut;
                }
            }
            Ok(_) => break Ok(()),
            Err(failure) => break Err(failure),
        }
        turns(0);
    };
    if has_waited {
        // A page that the disk has brought for the steps stays in memory until then.
        let_go_of_files();
    } else if is_later {
        // Whoever has deleted the file meanwhile has left it to this call.
        reap();
    }
    Some(resized)
}
