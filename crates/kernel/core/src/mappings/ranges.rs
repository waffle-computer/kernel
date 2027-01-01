//! A request can start or end inside an existing part. The allocation covers
//! whole parts, so the address that libc returns can lie above its base.
use super::{Maps, part_of};
use crate::pages::LARGEST;
use abi::layout::Errno;
use abi::mappings::{PAGE, PIECE, flags};
use ground::free::Table;
use ground::ids::{MemoryId, MemoryMapId, MemoryObjectId};

/// What a program asks for. A file that isn't in the store can be longer than any that is.
#[derive(Clone, Copy)]
pub(super) struct Window {
    offset: u64,
    length: u32,
}

impl Window {
    #[inline(always)]
    pub fn new(offset: i64, length: u32) -> Result<Self, Errno> {
        if offset < 0 || !(offset as u64).is_multiple_of(PAGE.into()) || !aligned(length) {
            return Err(Errno::EINVAL);
        }
        Ok(Self {
            offset: offset as u64,
            length,
        })
    }

    #[inline(always)]
    pub fn in_store(self) -> Result<Range, Errno> {
        if self.offset + u64::from(self.length) > LARGEST as u64 {
            return Err(Errno::EOVERFLOW);
        }
        let from = (self.offset / u64::from(PIECE)) as u32;
        Ok(Range {
            from,
            end: from + self.length / PIECE,
        })
    }
}

#[derive(Clone, Copy)]
pub(super) struct Range {
    pub from: u32,
    pub end: u32,
}

impl Range {
    #[inline(always)]
    pub fn cover(mut self, file: Option<MemoryObjectId>) -> Self {
        let mut next = file.and_then(|id| id.row().parts().get());
        for _ in 0..MemoryObjectId::MOST {
            let Some(id) = next else { break };
            let part = id.part();
            let from = part.from().get();
            if from >= self.end {
                break;
            }
            let end = from + part.pieces().get();
            if end > self.from {
                self.from = self.from.min(from);
                self.end = self.end.max(end);
            }
            next = part.next_of_file().get();
        }
        self
    }

    #[inline(always)]
    pub fn bytes(self) -> Result<u32, Errno> {
        (self.end - self.from)
            .checked_mul(PIECE)
            .ok_or(Errno::ENOMEM)
    }
}

#[inline(always)]
pub fn aligned(value: u32) -> bool {
    value != 0 && value.is_multiple_of(PAGE)
}

#[inline(always)]
fn overlaps(a: u32, bytes: u32, b: u32, length: u32) -> bool {
    u64::from(a) < u64::from(b) + u64::from(length)
        && u64::from(b) < u64::from(a) + u64::from(bytes)
}

#[derive(Clone, Copy)]
pub(super) struct Space {
    pub copy: u32,
    pub twin: u32,
    pub capacity: u32,
}

impl Space {
    #[inline(always)]
    pub fn fits(
        self,
        memory: MemoryId,
        bytes: u32,
        existing: Option<MemoryMapId>,
        write: bool,
    ) -> Result<(), Errno> {
        if self.capacity != bytes {
            return Err(Errno::EAGAIN);
        }
        let had_twin = existing.is_some_and(|id| !id.row().twin().is(0));
        if let Some(id) = existing
            && (!id.row().address().is(self.copy) || had_twin && !id.row().twin().is(self.twin))
        {
            return Err(Errno::EAGAIN);
        }
        if !write && !had_twin && self.twin != 0 {
            return Err(Errno::EINVAL);
        }
        if existing.is_none() {
            check_free(memory, self.copy, bytes)?;
        }
        if !write || had_twin {
            return Ok(());
        }
        if overlaps(self.copy, bytes, self.twin, bytes) {
            return Err(Errno::EINVAL);
        }
        check_free(memory, self.twin, bytes)
    }
}

fn check_free(memory: MemoryId, start: u32, bytes: u32) -> Result<(), Errno> {
    if !aligned(start) {
        return Err(Errno::EINVAL);
    }
    let pages = memory.row().pages().load();
    if start / PAGE + bytes / PAGE > pages {
        return Err(Errno::EFAULT);
    }
    for id in Maps::all(memory) {
        let row = id.row();
        let size = part_of(id).part().pieces().get() * PIECE;
        if overlaps(start, bytes, row.address().get(), size)
            || !row.twin().is(0) && overlaps(start, bytes, row.twin().get(), size)
        {
            return Err(Errno::EINVAL);
        }
    }
    Ok(())
}

/// Only a range spanning the allocation's first and last parts can release it.
/// A guest cannot combine adjacent allocations by choosing a larger length.
#[inline(always)]
pub(super) fn previous(memory: MemoryId, address: u32, length: u32) -> Result<MemoryMapId, Errno> {
    if !aligned(address) || !aligned(length) {
        return Err(Errno::EINVAL);
    }
    let end = u64::from(address) + u64::from(length);
    let mut first = None;
    for id in Maps::all(memory) {
        let row = id.row();
        let bits = row.flags().load();
        let base = row.address().get();
        let limit =
            u64::from(base) + u64::from(part_of(id).part().pieces().get()) * u64::from(PIECE);
        let start = first.unwrap_or(id);
        if bits & flags::LAST == 0 {
            first = Some(start);
            continue;
        }
        first = None;
        let low = start.row().address().get();
        let first_length = part_of(start).part().pieces().get() * PIECE;
        if address.wrapping_sub(low) >= first_length || end <= u64::from(base) || end > limit {
            continue;
        }
        if start.row().flags().load() & flags::CHANGING != 0 {
            return Err(Errno::EAGAIN);
        }
        return Ok(start);
    }
    Err(Errno::EINVAL)
}

/// Only equally entitled copies can share one protection and reference count.
#[inline(always)]
pub(super) fn matching(
    memory: MemoryId,
    file: MemoryObjectId,
    range: Range,
    may: bool,
) -> Option<MemoryMapId> {
    let mut first = None;
    for id in Maps::all(memory) {
        let row = id.row();
        let bits = row.flags().load();
        let start = first.unwrap_or(id);
        if bits & flags::LAST == 0 {
            first = Some(start);
            continue;
        }
        first = None;
        let part = part_of(start).part();
        if !part.of_file().is(Some(file)) || !part.from().is(range.from) {
            continue;
        }
        let last = part_of(id).part();
        if (bits & flags::MAY_WRITE != 0) == may
            && last.from().get() + last.pieces().get() == range.end
        {
            return Some(start);
        }
    }
    None
}
