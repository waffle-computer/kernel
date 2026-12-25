//! `lseek`: where the next `read` or `write` of an open file begins.
use crate::attributes::node_behind;
use crate::calls::{Behind, Caller, begin};
use crate::pages::LARGEST;
use crate::proc;
use abi::layout::{Errno, FileKind, Whence};
use abi::{LongAnswer, Numbered, Refusal};
use ground::ids::Node;
use ground::lock::{self, Outside};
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
    let row = me.file(fd)?;
    // Nobody else moves it or closes the file then.
    if me.is_alone() && row.refs().is(1) {
        let Some((handle, to)) = next_position(row, offset, whence)? else {
            return Ok(0);
        };
        handle.position().without_lock().put(to);
        return Ok(to as u64);
    }
    lock::with_hot(outside, me.worker, |locked| {
        let Some((handle, to)) = next_position(me.file(fd)?, offset, whence)? else {
            return Ok(0);
        };
        locked.set_hot(handle.position(), to);
        Ok(to as u64)
    })
}
/// Where it goes. Nothing for `/dev/null` and the like, which stay at 0 as on Linux.
#[inline(always)]
fn next_position(
    file: &File,
    offset: i64,
    whence: i32,
) -> Result<Option<(&'static Handle, f64)>, Refusal> {
    match Behind::of(file.kind().get()) {
        Behind::Store if file.kind().is(FileKind::Device) => return Ok(None),
        Behind::Store => {}
        Behind::Pipe(_) | Behind::Fifo | Behind::Terminal => return Err(Errno::ESPIPE.into()),
        Behind::Elsewhere => return Err(Refusal::NotHere),
    }
    let handle = file.handle().get().ok_or(Refusal::NotHere)?.row();
    let from = match Whence::from_number(whence) {
        Some(Whence::Set) => 0.0,
        Some(Whence::Cur) => handle.position().get(),
        Some(Whence::End) => match node_behind(file)? {
            Node::Stored(inode) => inode.row().size().get(),
            Node::Computed(file) if proc::has_end(file) => 0.0,
            Node::Computed(_) => return Err(Errno::EINVAL.into()),
        },
        None => return Err(Errno::EINVAL.into()),
    };
    let to = from + offset as f64;
    if (0.0..=LARGEST).contains(&to) {
        Ok(Some((handle, to)))
    } else {
        Err(Errno::EINVAL.into())
    }
}
