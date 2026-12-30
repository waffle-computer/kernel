//! The page owns a part's buffer. A bit counts a recipient from just before
//! the send until it has forgotten the buffer, including time in transit.
use crate::calls::begin;
use crate::loads::is_disk_gone;
use abi::layout::{Durable, Errno, MemoryObjectKind, store};
use abi::mappings::{self, Buffer, PartState};
use abi::{Answer, Numbered, Refusal};
use ground::free::Table;
use ground::ids::{InodeId, MemoryObjectId, Owner};
use ground::lock::{self, Locked, Quiet};
use ground::tables::mappings::MemoryPart;
use ground::tables::store::head;
use ground::word::{Named, Word};

const _: mappings::Part = mapping_part;
const _: mappings::MappingBuffer = mapping_buffer;
const NO_HOLDER: i32 = 0;

#[inline(always)]
pub(super) fn object(reference: u32) -> Result<MemoryObjectId, Errno> {
    if !(1..=MemoryObjectId::MOST).contains(&reference) {
        return Err(Errno::EINVAL);
    }
    Ok(MemoryObjectId::at(reference - 1))
}

#[inline(always)]
pub(super) fn inode(_: Quiet, part: &MemoryPart) -> Option<InodeId> {
    let file = part.of_file().get()?.row();
    if !file.kind().is(MemoryObjectKind::File) {
        return None;
    }
    file.file().get()
}

#[inline(always)]
fn stored(inode: InodeId) -> bool {
    inode.row().volume().is(store::FIRST_VOLUME)
        && head().durable().is(Durable::Disk)
        && !is_disk_gone()
}

mod snapshot {
    const SLOT: u32 = size_of::<u64>() as u32;
    pub const OF_FILE: u32 = 0;
    pub const FROM: u32 = OF_FILE + SLOT;
    pub const PIECES: u32 = FROM + SLOT;
    pub const FILLED: u32 = PIECES + SLOT;
    pub const BRINGS: u32 = FILLED + SLOT;
    pub const SAVED: u32 = BRINGS + SLOT;
    pub const KNOWN: u32 = SAVED + SLOT;
    pub const INODE: u32 = KNOWN + 3 * SLOT;
    pub const STORED: u32 = INODE + SLOT;
}

/// Read the whole snapshot before yielding. Leaving can outlive both file rows.
#[unsafe(no_mangle)]
pub extern "C" fn mapping_part(caller: u32, part: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let id = object(part)?;
        if !id.row().kind().is(MemoryObjectKind::Part) {
            return Ok::<_, Refusal>(PartState::None);
        }
        let row = id.part();
        let state = row.state().get().ok_or(Errno::EIO)?;
        let file = row.of_file().get().filter(|_| state != PartState::Leaving);
        let node = file.and_then(|_| inode(locked.quiet(), row));
        let stage = me.area().stage();
        stage.put_long(snapshot::OF_FILE, file.map_or(0, |id| id.word() as u64));
        stage.put_long(snapshot::FROM, row.from().get().into());
        stage.put_long(snapshot::PIECES, row.pieces().get().into());
        stage.put_long(snapshot::FILLED, row.filled().get().into());
        stage.put_long(snapshot::BRINGS, row.brings().load_long());
        stage.put_long(snapshot::SAVED, row.saved().get());
        for (index, word) in row.known().iter().enumerate() {
            let offset = index as u32 * size_of::<u64>() as u32;
            stage.put_long(snapshot::KNOWN + offset, word.get().into());
        }
        stage.put_long(snapshot::INODE, node.map_or(0, |id| id.number().into()));
        stage.put_long(snapshot::STORED, node.is_some_and(stored).into());
        Ok(state)
    })
    .map_or_else(Answer::from, |state| Answer::from_number(state.number()))
}

#[inline(always)]
fn recipient(index: u32) -> Result<Owner, Errno> {
    let owner = Owner::at(index);
    if owner == Owner::PAGE {
        return Err(Errno::EINVAL);
    }
    Ok(owner)
}

#[inline(always)]
fn bit(row: &MemoryPart, owner: Owner) -> (&Word<u32>, u32) {
    // Cut::at requires a power of two. The disk has a third word to itself.
    let Some(word) = row.known().get((owner.index() / u32::BITS) as usize) else {
        ground::trap()
    };
    (word, 1u32.wrapping_shl(owner.index()))
}

#[inline(always)]
pub(super) fn knows(_: Quiet, row: &MemoryPart, owner: Owner) -> bool {
    let (word, mask) = bit(row, owner);
    owner == Owner::PAGE || word.get() & mask != 0
}

#[inline(always)]
pub(super) fn forget(locked: Locked, row: &MemoryPart, owner: Owner) {
    let (word, mask) = bit(row, owner);
    let before = word.get();
    if before & mask != 0 {
        locked.set(word, before & !mask);
    }
}

#[inline(always)]
fn empty(row: &MemoryPart) -> bool {
    row.known().iter().all(|word| word.is(0))
}

#[unsafe(no_mangle)]
pub extern "C" fn mapping_buffer(caller: u32, part: u32, action: i32, owner: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let Some(action) = Buffer::from_number(action) else {
        return Refusal::from(Errno::EINVAL).into();
    };
    let result = lock::with(&mut outside, me.worker, |locked| {
        let id = object(part)?;
        if !id.row().kind().is(MemoryObjectKind::Part) {
            return Err(Errno::EAGAIN.into());
        }
        if action == Buffer::Drop {
            return drop_buffer(locked, id.part(), recipient(owner)?);
        }
        if me.worker != Owner::PAGE {
            return Err(Errno::EPERM.into());
        }
        change(locked, id, action, owner)
    });
    if result.is_ok() && action == Buffer::Refuse {
        // No buffer will ever arrive to wake any of the waiting Workers.
        lock::wake_everybody(&mut outside, me.worker);
    }
    result.into()
}

#[inline(always)]
fn drop_buffer(locked: Locked, row: &MemoryPart, owner: Owner) -> Result<bool, Refusal> {
    // Only the sender can undo a failed post while the buffer is live.
    if locked.worker() != Owner::PAGE
        && (locked.worker() != owner || !row.state().is(PartState::Leaving))
    {
        return Err(Errno::EPERM.into());
    }
    if row.busy().load() == owner.word() {
        return Err(Errno::EBUSY.into());
    }
    forget(locked, row, owner);
    Ok(false)
}

#[inline(always)]
fn change(locked: Locked, id: MemoryObjectId, action: Buffer, owner: u32) -> Result<bool, Refusal> {
    let row = id.part();
    let state = row.state().get().ok_or(Errno::EIO)?;
    match action {
        Buffer::Share => return share(locked, row, state, recipient(owner)?),
        Buffer::Ready if state == PartState::Asked => locked.set(row.state(), PartState::Ready),
        Buffer::Refuse if state == PartState::Asked => {
            if !empty(row) {
                return Err(Errno::EBUSY.into());
            }
            let file = row.of_file().get().ok_or(Errno::EIO)?;
            super::unlink_part(locked, file, id)?;
            locked.set(row.state(), PartState::Refused);
        }
        Buffer::Free if state == PartState::Leaving => {
            if !empty(row) || !row.maps().is(None) || row.busy().load() != NO_HOLDER {
                return Err(Errno::EBUSY.into());
            }
            locked.set(row.state(), PartState::None);
            locked.set(id.row().kind(), MemoryObjectKind::Free);
        }
        Buffer::Drop | Buffer::Ready | Buffer::Refuse | Buffer::Free => {
            return Err(Errno::EAGAIN.into());
        }
    }
    Ok(false)
}

#[inline(always)]
fn share(
    locked: Locked,
    row: &MemoryPart,
    state: PartState,
    target: Owner,
) -> Result<bool, Refusal> {
    if !matches!(state, PartState::Asked | PartState::Ready | PartState::Full) {
        return Err(Errno::EAGAIN.into());
    }
    if target == Owner::DISK && !inode(locked.quiet(), row).is_some_and(stored) {
        return Ok(false);
    }
    let (word, mask) = bit(row, target);
    let before = word.get();
    if before & mask != 0 {
        return Ok(false);
    }
    locked.set(word, before | mask);
    Ok(true)
}
