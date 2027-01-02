//! A mapped wait belongs to a word in a file. The copy may disappear or be
//! replaced while the thread sleeps, so completion uses only the saved file.
use super::{part_of, turns};
use crate::calls::Caller;
use abi::layout::Errno;
use abi::mappings::PIECE;
use abi::{Refusal, Small};
use ground::free::Table;
use ground::ids::MemoryObjectId;
use ground::lock::{Locked, Quiet};
use ground::tables::processes::Process;

const WORD: u32 = size_of::<u32>() as u32;

/// The part and byte offset are needed only for the bridge's atomic load.
#[derive(Clone, Copy)]
pub(crate) struct Mapped {
    pub file: MemoryObjectId,
    pub word: u32,
    part: MemoryObjectId,
    offset: u32,
}

/// A naturally aligned wait64 cannot cross a part boundary, and notify
/// names the same word for both widths.
#[inline(always)]
pub(crate) fn resolve(
    quiet: Quiet,
    process: &Process,
    address: u32,
) -> Result<Option<Mapped>, Refusal> {
    let Some(memory) = process.memory().get() else {
        if process.pending_maps().get().is_some() {
            return Err(Errno::EAGAIN.into());
        }
        return Ok(None);
    };
    // A lost member of a memory group does not invalidate the other
    // members' private words. Only a mapped copy can be torn.
    if memory.row().maps().is(None) {
        return Ok(None);
    }
    turns::intact(quiet, memory)?;
    let Some(map) = turns::find(quiet, memory, address, WORD) else {
        return Ok(None);
    };
    if !address.is_multiple_of(WORD) {
        return Err(Errno::EINVAL.into());
    }
    let part = part_of(map);
    let file = part.part().of_file().get().ok_or(Errno::EFAULT)?;
    let offset = address - map.row().address().get();
    let word = part
        .part()
        .from()
        .get()
        .checked_mul(PIECE / WORD)
        .and_then(|first| first.checked_add(offset / WORD))
        .ok_or(Errno::EOVERFLOW)?;
    Ok(Some(Mapped {
        file,
        word,
        part,
        offset,
    }))
}

pub(crate) struct Home(MemoryObjectId);
impl Small for Home {
    #[inline(always)]
    fn small(self) -> u32 {
        self.0.index()
    }
}
impl Mapped {
    #[inline(always)]
    pub fn stage(self, me: Caller) -> Home {
        me.area().stage().put_long(0, self.offset.into());
        Home(self.part)
    }
}

/// File.Waiters defers retirement of every part, including a different
/// part from the one that the last waiter used. The page sweeps on this wake.
pub(crate) fn released(locked: Locked, file: MemoryObjectId) {
    let mut next = file.row().parts().get();
    for _ in 0..MemoryObjectId::MOST {
        let Some(part) = next else { return };
        if part.part().maps().is(None) {
            locked.wake_system();
            return;
        }
        next = part.part().next_of_file().get();
    }
}
