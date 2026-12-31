//! A file owns disjoint parts. An allocation is a consecutive run of rows
//! on one memory's list, one copy of each whole part that the request hits.
pub(crate) mod access;
mod admission;
mod backing;
mod buffers;
pub(crate) mod disk;
pub(crate) mod fork;
pub(crate) mod futex;
pub(crate) mod gate;
pub(crate) mod lifecycle;
mod lifetime;
mod parts;
mod protection;
mod publication;
mod ranges;
pub(crate) mod recovery;
mod resize;
pub(crate) mod turns;
mod visits;

use abi::layout::Errno;
use abi::mappings::flags;
use ground::free::Table;
use ground::ids::{MemoryId, MemoryMapId, MemoryObjectId};
use ground::lock::Locked;
use ground::word::Named;

pub(crate) use lifetime::{drop_map, has_unsaved};
pub(crate) use parts::unlink_part;

// Rollback information lives only while CHANGING is set. A duplicate can
// acquire a twin without acquiring a second writer or a second copy.
const CREATING: u32 = 1 << 5;
const NEW_TWIN: u32 = 1 << 6;
const UPGRADING: u32 = 1 << 7;
const TRANSIENT: u32 = flags::CHANGING | CREATING | NEW_TWIN | UPGRADING;

#[inline(always)]
pub(crate) fn change_flags(locked: Locked, id: MemoryMapId, bits: u32) {
    let word = id.row().flags();
    locked.set(word, bits);
    locked.confirm(word);
}

#[inline(always)]
pub(crate) fn part_of(id: MemoryMapId) -> MemoryObjectId {
    let Some(part) = id.row().part().get() else {
        ground::trap()
    };
    part
}

#[inline(always)]
fn reference(value: u32) -> Result<MemoryMapId, Errno> {
    if value > MemoryMapId::MOST {
        return Err(Errno::EINVAL);
    }
    MemoryMapId::from_word(value as i32).ok_or(Errno::EINVAL)
}

/// Reads the next link before yielding the row, so a caller can unlink it.
pub(crate) struct Maps {
    next: Option<MemoryMapId>,
    left: u32,
    one: bool,
}

impl Maps {
    #[inline(always)]
    pub(crate) fn all(memory: MemoryId) -> Self {
        Self {
            next: memory.row().maps().get(),
            left: MemoryMapId::MOST,
            one: false,
        }
    }

    #[inline(always)]
    pub(crate) fn allocation(first: MemoryMapId) -> Self {
        Self {
            next: Some(first),
            left: MemoryMapId::MOST,
            one: true,
        }
    }
}

impl Iterator for Maps {
    type Item = MemoryMapId;

    #[inline(always)]
    fn next(&mut self) -> Option<Self::Item> {
        let id = self.next?;
        if self.left == 0 {
            ground::trap();
        }
        self.left -= 1;
        let row = id.row();
        self.next = if self.one && row.flags().load() & flags::LAST != 0 {
            None
        } else {
            row.next_of_memory().get()
        };
        Some(id)
    }
}
