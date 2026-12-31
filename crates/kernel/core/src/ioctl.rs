//! `ioctl` on what is no terminal. All that it can ask there is how many bytes a `read` would find, with `FIONREAD`.
use crate::calls::{Behind, Caller};
use crate::fifos::pipe_behind;
use crate::pipes::{self, End, held};
use crate::{notices, proc, sockets};
use abi::layout::{Device, Errno, FileKind, ioctl as request};
use abi::{Numbered, Refusal};
use ground::ids::{FileId, Node};
use ground::lock::{Locked, Quiet};
use ground::packed::Packed;
use ground::tables::files::File;

/// Puts the answer onto the stage, and says how many bytes that is.
#[inline(never)]
pub fn ask(locked: Locked, caller: u32, file: FileId, asked: u32) -> Packed<Result<u32, Refusal>> {
    Packed::new(answer(locked, Caller::of(caller), file.row(), asked))
}
#[inline(always)]
fn answer(locked: Locked, me: Caller, row: &'static File, asked: u32) -> Result<u32, Refusal> {
    let kind = row.kind().get();
    let bytes = match Behind::of(kind) {
        // Whoever asks has answered for terminals already, and nobody has an open file of a kind that there isn't.
        Behind::Tty | Behind::Master | Behind::Elsewhere => {
            row.broken(ground::Place::InvalidOpenFileKind)
        }
        Behind::Folder => return Err(Refusal::Outside),
        // It is only a name.
        _ if row.flags().get().is_path_only() => return Err(Errno::EBADF.into()),
        // As on Linux these don't say that they are no terminal, but that they don't know the question.
        Behind::Epoll => return Err(Errno::EINVAL.into()),
        Behind::Store if is_random(row) => return Err(Errno::EINVAL.into()),
        _ if asked != request::FIONREAD => return Err(Errno::ENOTTY.into()),
        Behind::Store => left_in(locked.quiet(), row)?,
        Behind::Pipe(End::Read) => pipes::readable(locked, row.pipe().get()),
        Behind::Pipe(End::Write) => held(row.pipe().get().row()),
        Behind::Fifo => held(pipe_behind(row).row()),
        Behind::Socket => sockets::unread(row.socket().get())?,
        Behind::Watching => notices::unread(row.inotify().get()),
        Behind::Event | Behind::Timer | Behind::Signals | Behind::Process => {
            return Err(Errno::ENOTTY.into());
        }
    };
    me.area().stage().put_word(0, bytes);
    Ok(size_of::<u32>() as u32)
}
#[inline(always)]
fn is_random(row: &File) -> bool {
    let is_device = row.kind().is(FileKind::Device);
    let device = Device::from_number(row.aux().get());
    is_device && matches!(device, Some(Device::Random | Device::Urandom))
}
/// How far the end of a file is from the position. That is less than nothing for a position behind it, and always counts from 0
/// in `/proc`, where no file says how long it is. The program gets the low half of a longer number.
#[inline(always)]
fn left_in(quiet: Quiet, row: &File) -> Result<u32, Refusal> {
    let handle = row.open_handle(quiet);
    let size = match (row.kind().get(), handle.open_node(quiet)) {
        (Some(FileKind::Regular | FileKind::Image), Node::Stored(inode)) => {
            inode.row().size().get()
        }
        (_, Node::Computed(file)) if !proc::is_directory(file) => 0.0,
        _ => return Err(Errno::ENOTTY.into()),
    };
    Ok((size - handle.row().position().get()) as i64 as u32)
}
