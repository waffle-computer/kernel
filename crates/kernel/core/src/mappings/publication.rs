//! Tell everybody that the bytes of a part are about to change. The host calls
//! this under Busy, before it marks a piece or stores a byte in the buffer.
use super::buffers;
use crate::calls::begin;
use crate::inodes::{Times, touch_file};
use abi::layout::{Errno, MemoryObjectKind};
use abi::mappings::{PartState, Publish};
use abi::{Answer, Refusal};
use ground::edit::edit;
use ground::free::Table;
use ground::host;
use ground::ids::{MemoryObjectId, Owner};
use ground::word::Word;

const _: Publish = mapping_publish;

/// `brings` is what the holder knows, so nobody publishes on an old look.
///
/// A file call has changed its inode in the step that allowed the write. Then
/// only Brings is left, which Busy guards alone. So the copy after that step
/// waits for nobody, not even on the page.
///
/// The stores of a `program` reach the inode here. Without that a Worker would
/// start the program that it compiled from the bytes before, and an update of
/// the system image would replace the file as if nobody had written to it.
#[unsafe(no_mangle)]
pub extern "C" fn mapping_publish(caller: u32, part: u32, brings: u64, program: bool) -> Answer {
    let (me, mut outside) = begin(caller);
    let id = match buffers::object(part) {
        Ok(id) => id,
        Err(errno) => return Refusal::from(errno).into(),
    };
    if !program {
        return held(me.worker, id, brings)
            .map(|word| word.without_lock().store_long(brings.wrapping_add(1)))
            .into();
    }
    let ms = host::now(&outside);
    edit(&mut outside, me.worker, |edit| {
        let word = held(me.worker, id, brings)?;
        let inode = buffers::inode(edit.quiet(), id.part()).ok_or(Errno::EIO)?;
        edit.open(inode);
        let size = inode.row().size().get();
        touch_file(edit, inode, size, Times::take(edit.quiet(), ms), None);
        let mut notes = edit.notes();
        notes.note(word);
        notes.mark();
        // Programs look at it without the lock, to see whether they need Busy.
        word.without_lock().store_long(brings.wrapping_add(1));
        Ok::<_, Refusal>(())
    })
    .into()
}

/// The number that the holder may raise. Nobody frees or empties a part while
/// somebody has its Busy, so all of this stays true without the lock.
#[inline(always)]
fn held(owner: Owner, id: MemoryObjectId, brings: u64) -> Result<&'static Word<u64>, Refusal> {
    let part = id.part();
    let is_part = id.row().kind().load() == Some(MemoryObjectKind::Part);
    if !is_part || part.busy().load() != owner.word() {
        return Err(Errno::EPERM.into());
    }
    if !part.state().is(PartState::Full) || part.brings().load_long() != brings {
        return Err(Errno::EAGAIN.into());
    }
    Ok(part.brings())
}
