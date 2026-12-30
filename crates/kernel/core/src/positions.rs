//! `lseek`: where the next `read` or `write` of an open file begins.
use crate::calls::{ANOTHER_BY_NOW, Behind, Caller, begin, handle_of, node_at};
use crate::pages::LARGEST;
use crate::proc;
use abi::layout::{Errno, FileKind, Whence};
use abi::{LongAnswer, Numbered, Refusal};
use ground::ids::Node;
use ground::lock::{self, Outside, Quiet};
use ground::tables::files::File;
use ground::tables::store::Handle;

/// Moves the position and answers where it is now.
#[unsafe(no_mangle)]
pub extern "C" fn seek(caller: u32, fd: i32, offset: i64, whence: i32) -> LongAnswer {
    let (me, mut outside) = begin(caller);
    move_position(&mut outside, me, fd, offset, whence).into()
}
#[inline(always)]
fn move_position(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    offset: i64,
    whence: i32,
) -> Result<u64, Refusal> {
    if me.is_alone() {
        let row = me.file(fd)?;
        // Nobody else moves it or closes the file then.
        if row.refs().is(1) {
            match next_position(None, row, offset, whence) {
                Ok(None) => return Ok(0),
                Ok(Some((handle, to))) => {
                    handle.position().without_lock().put(to);
                    return Ok(to as u64);
                }
                Err(ANOTHER_BY_NOW) => {}
                Err(refusal) => return Err(refusal),
            }
        }
    }
    lock::with_hot(outside, me.worker, |locked| {
        let Some((handle, to)) = next_position(Some(locked.quiet()), me.file(fd)?, offset, whence)?
        else {
            return Ok(0);
        };
        locked.set_hot(handle.position(), to);
        Ok(to as u64)
    })
}
/// Where it goes. Nothing for `/dev/null` and the like, which stay at 0 as on Linux.
#[inline(always)]
fn next_position(
    quiet: Option<Quiet>,
    file: &File,
    offset: i64,
    whence: i32,
) -> Result<Option<(&'static Handle, f64)>, Refusal> {
    let whence = Whence::from_number(whence).ok_or(Errno::EINVAL)?;
    let kind = file.kind().get();
    if matches!(
        kind,
        Some(FileKind::Device | FileKind::Epoll | FileKind::Event | FileKind::Timer)
    ) {
        return Ok(None);
    }
    Behind::of(kind).stored_or(quiet, file, Errno::ESPIPE)?;
    let id = handle_of(quiet, file)?;
    let handle = id.row();
    let from = match whence {
        Whence::Set => 0.0,
        Whence::Cur => handle.position().get(),
        Whence::End => match node_at(quiet, id)? {
            Node::Stored(inode) => inode.row().size().get(),
            Node::Computed(file) if proc::has_end(file) => 0.0,
            Node::Computed(_) => return Err(Errno::EINVAL.into()),
        },
    };
    let to = from + offset as f64;
    if (0.0..=LARGEST).contains(&to) {
        Ok(Some((handle, to)))
    } else {
        Err(Errno::EINVAL.into())
    }
}
