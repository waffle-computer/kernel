//! The last copy leaves its part for a save. Only retirement can release
//! the inode, after the bytes are safe or nobody can read them again.
use super::{Maps, buffers, change_flags, part_of, parts, turns, unlink_part};
use crate::calls::begin;
use abi::layout::{Errno, MemoryObjectKind, store};
use abi::mappings::{PartState, Retire, flags};
use abi::{Answer, Refusal};
use ground::edit::edit;
use ground::free::Table;
use ground::ids::{MemoryMapId, MemoryObjectId, Owner};
use ground::lock::{Locked, Quiet};
use ground::word::{OrZero, Word};

type Link = Word<OrZero<MemoryMapId>>;

#[inline(never)]
fn remove(locked: Locked, mut link: &Link, id: MemoryMapId, by_part: bool) {
    for _ in 0..MemoryMapId::MOST {
        let Some(here) = link.get() else { break };
        let row = here.row();
        let next = if by_part {
            row.next_of_part()
        } else {
            row.next_of_memory()
        };
        if here == id {
            locked.set(link, next.get());
            return;
        }
        link = next;
    }
    ground::trap()
}

#[inline(never)]
pub(crate) fn drop_map(locked: Locked, id: MemoryMapId) {
    let row = id.row();
    let part = part_of(id).part();
    if let Some(memory) = row.memory().get() {
        remove(locked, memory.row().maps(), id, false);
    }
    remove(locked, part.maps(), id, true);
    if row.flags().load() & (flags::WRITABLE | flags::MAY_WRITE) != 0 {
        let Some(file) = part.of_file().get() else {
            ground::trap()
        };
        locked.add(file.row().writers(), -1);
    }
    change_flags(locked, id, 0);
    locked.set(row.part(), None);
}

#[inline(never)]
pub(super) fn release(locked: Locked, first: MemoryMapId) -> bool {
    let last = first.row().count().is(1);
    for id in Maps::allocation(first) {
        if last {
            drop_map(locked, id);
            continue;
        }
        locked.add(id.row().count(), -1);
        change_flags(locked, id, id.row().flags().load() & !flags::CHANGING);
    }
    last
}

/// Bytes of a stored file that are only in a buffer. A sync has to wait for
/// the disk Worker, even if no file has changed for it yet.
#[inline(never)]
pub(crate) fn has_unsaved(_: Quiet) -> bool {
    MemoryObjectId::first(MemoryObjectId::MOST).any(|id| {
        let row = id.part();
        id.row().kind().is(MemoryObjectKind::Part)
            && row.state().is(PartState::Full)
            && row.saved().get() != row.brings().load_long()
            && row
                .of_file()
                .get()
                .and_then(|file| file.row().file().get())
                .is_some_and(|inode| inode.row().volume().is(store::FIRST_VOLUME))
    })
}

const _: Retire = mapping_retire;

#[unsafe(no_mangle)]
pub extern "C" fn mapping_retire(caller: u32, part: u32, lost: bool) -> Answer {
    let (me, mut outside) = begin(caller);
    edit(&mut outside, me.worker, |edit| {
        let id = buffers::object(part)?;
        if !id.row().kind().is(MemoryObjectKind::Part) {
            return Err(Refusal::from(Errno::EINVAL));
        }
        let row = id.part();
        let state = row.state().get().ok_or(Errno::EIO)?;
        if matches!(state, PartState::Leaving | PartState::None) || !row.maps().is(None) {
            return Ok(false);
        }
        let file = row.of_file().get().ok_or(Errno::EIO)?;
        // A refused part never had a buffer a futex could see. The attached
        // parts still hold the file open until their waiters leave.
        if state != PartState::Refused && !file.row().waiters().is(0) {
            return Ok(false);
        }
        if matches!(state, PartState::Ready | PartState::Full)
            && !turns::holds(edit.quiet(), me.worker, id)
        {
            return Err(Errno::EBUSY.into());
        }
        let inode = file.row().file().get().ok_or(Errno::EIO)?.row();
        let discarded = inode.links().is(0) && inode.opens().is(1);
        if lost && me.worker != Owner::PAGE {
            return Err(Errno::EPERM.into());
        }
        if !discarded && !lost && row.saved().get() != row.brings().load_long() {
            return Ok(false);
        }
        if state != PartState::Refused {
            unlink_part(*edit, file, id)?;
        }
        edit.set(row.state(), PartState::Leaving);
        edit.set(row.of_file(), None);
        parts::forget_file(edit, file)?;
        Ok(true)
    })
    .into()
}
