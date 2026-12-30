//! Choose a source under the lock that protects the page operation. A mapping
//! need rolls back the step. The same call after taking Busy repeats the file
//! lookup and recomputes the position, the size and the range.
use super::turns;
use crate::calls::Caller;
use crate::memory_files;
use crate::needs::{Need, TRANSFER};
use crate::pages::{
    Extent, Halt, Spared, missing_map, page_index, page_to_write, pages_of, place_of, small_step,
};
use crate::writes;
use abi::Refusal;
use abi::layout::{Errno, MemoryObjectKind, mode_flag};
use abi::mappings::{PIECE, PartState};
use ground::Cut;
use ground::edit::Edit;
use ground::free::Table;
use ground::ids::{InodeId, MemoryObjectId};
use ground::lock::Quiet;
use ground::packed::Packed;
use ground::tables::area::{Area, STAGE_BYTES};
use ground::tables::store::Place;
use ground::word::Named;

/// A file can extend past 4 GiB. Only part-relative offsets fit a buffer index.
#[derive(Clone, Copy)]
pub(super) struct Part {
    pub id: MemoryObjectId,
    pub start: u64,
    pub end: u64,
}

impl Part {
    #[inline(always)]
    fn of(id: MemoryObjectId) -> Part {
        let row = id.part();
        let start = u64::from(row.from().get()) * u64::from(PIECE);
        let end = start + u64::from(row.pieces().get()) * u64::from(PIECE);
        Part { id, start, end }
    }

    #[inline(always)]
    pub(super) fn held(self, quiet: Quiet, me: Caller) -> Result<bool, Refusal> {
        if let Some(memory) = me.process.memory().get() {
            turns::intact(quiet, memory)?;
        }
        Ok(self.id.part().state().is(PartState::Full) && turns::holds(quiet, me.worker, self.id))
    }

    #[inline(always)]
    fn require(self, quiet: Quiet, me: Caller) -> Result<(), Refusal> {
        if !self.held(quiet, me)? {
            return Err(Need::Mapping(self.id).note(me.area()));
        }
        Ok(())
    }

    /// OUT[0] is the page's order cursor. The host consumes this tag and the
    /// other three words only on success, before it releases Busy or yields.
    #[inline(always)]
    fn transfer(self, area: &Area, from: u64, zeros: u32, bytes: u32) {
        let out = area.reply();
        out.at(1).put((from - self.start) as i32);
        out.at(2).put(zeros as i32);
        out.at(3).put(bytes as i32);
        area.need_count().put(self.id.word() as u32);
        area.need_first().put(TRANSFER);
    }
}

/// First part intersecting [from, end). An unfinished fill also owns the
/// range. Treating it as a hole would let a writer race the page it loaded.
#[inline(always)]
pub(super) fn first(
    quiet: Quiet,
    inode: InodeId,
    from: u64,
    end: u64,
) -> Result<Option<Part>, Refusal> {
    if from >= end || !inode.row().mode().get().has(mode_flag::MEMORY_OBJECT) {
        return Ok(None);
    }
    Ok(find(quiet, inode, from, end).unpack()?.map(Part::of))
}

#[inline(never)]
fn find(
    quiet: Quiet,
    inode: InodeId,
    from: u64,
    end: u64,
) -> Packed<Result<Option<MemoryObjectId>, Refusal>> {
    let mut next = memory_files::object(quiet, inode).and_then(|file| file.parts().get());
    for _ in 0..MemoryObjectId::MOST {
        let Some(id) = next else {
            return Packed::new(Ok(None));
        };
        let row = id.part();
        if !id.row().kind().is(MemoryObjectKind::Part)
            || row
                .of_file()
                .get()
                .and_then(|owner| owner.row().file().get())
                != Some(inode)
            || !matches!(
                row.state().get(),
                Some(PartState::Asked | PartState::Ready | PartState::Full)
            )
        {
            return Packed::new(Err(Errno::EIO.into()));
        }
        let part = Part::of(id);
        if part.start >= end {
            return Packed::new(Ok(None));
        }
        if part.end > from {
            return Packed::new(Ok(Some(id)));
        }
        next = row.next_of_file().get();
    }
    Packed::new(Err(Errno::EIO.into()))
}

/// The ordinary tail clear must never overwrite bytes already copied by
/// a Ready fill. The enclosing change schedules the zero range in home.
#[inline(always)]
pub(crate) fn mapped(quiet: Quiet, inode: InodeId, byte: u64) -> Result<bool, Refusal> {
    Ok(first(quiet, inode, byte, byte + 1)?.is_some())
}

pub(crate) enum Source {
    Pages(u32),
    Home(u32),
}

/// A stage can straddle parts. Finish the prefix and resolve the next byte
/// in a fresh step, never taking two Busy words.
#[inline(always)]
pub(crate) fn read(
    quiet: Quiet,
    me: Caller,
    inode: InodeId,
    from: f64,
    bytes: u32,
) -> Result<Source, Refusal> {
    let left = (inode.row().size().get() - from) as u32;
    let count = left.min(bytes).min(STAGE_BYTES);
    let byte = from as u64;
    let Some(part) = first(quiet, inode, byte, byte.saturating_add(u64::from(count)))? else {
        return Ok(Source::Pages(count));
    };
    if byte < part.start {
        return Ok(Source::Pages((part.start - byte) as u32));
    }
    part.require(quiet, me)?;
    let count = u64::from(count).min(part.end - byte) as u32;
    part.transfer(me.area(), byte, 0, count);
    Ok(Source::Home(count))
}

/// Changes of size may expose a gap. Never publish an intermediate length
/// if clearing the gap would require a second home.
#[inline(always)]
fn one(quiet: Quiet, inode: InodeId, from: u64, end: u64) -> Result<Option<Part>, Refusal> {
    let Some(part) = first(quiet, inode, from, end)? else {
        return Ok(None);
    };
    if first(quiet, inode, part.end, end)?.is_some() {
        return Err(Errno::EAGAIN.into());
    }
    Ok(Some(part))
}

/// Charge holes in the same edit as the new length. Already charged pages
/// need no copy and may still be on disk. A cold map must be brought first.
#[inline(never)]
fn back(edit: Edit, inode: InodeId, from: u64, end: u64) -> Packed<Result<(), Halt>> {
    let first = page_index(from as f64);
    let until = pages_of(end as f64);
    if until - first > small_step() {
        return Packed::new(Err(Errno::EAGAIN.into()));
    }
    edit.open(inode);
    let spared = Spared::by(edit, until - first);
    const ZERO: Extent = Extent {
        is_alone: false,
        keeps_some: true,
    };
    for index in first..until {
        if missing_map(inode.row(), index).is_some() {
            return Packed::new(Err(Halt::Cold(index)));
        }
        if place_of(inode.row(), index) != Place::Hole {
            continue;
        }
        if let Err(halt) = page_to_write(edit, inode, index, ZERO, spared).unpack() {
            return Packed::new(Err(halt));
        }
    }
    Packed::new(Ok(()))
}

/// Return the contiguous prefix that can be committed by this write. A
/// mapped prefix goes straight from the stage to home after the edit.
#[inline(always)]
pub(crate) fn write(
    edit: Edit,
    me: Caller,
    inode: InodeId,
    start: f64,
    bytes: u32,
) -> Result<Source, Halt> {
    let old = inode.row().size().get() as u64;
    let pos = start as u64;
    let end = pos + u64::from(bytes);
    let quiet = edit.quiet();
    let Some(part) = first(quiet, inode, old.min(pos), end)? else {
        return Ok(Source::Pages(bytes));
    };
    if pos < part.start {
        return Ok(Source::Pages((part.start - pos) as u32));
    }
    let from = old.min(pos).max(part.start);
    if pos >= part.end {
        // The gap alone crosses this part. The payload may end at the next.
        if first(quiet, inode, part.end, pos)?.is_some() {
            return Err(Errno::EAGAIN.into());
        }
        let next = first(quiet, inode, pos, end)?;
        if next.is_some_and(|next| next.start <= pos) {
            return Err(Errno::EAGAIN.into());
        }
        part.require(quiet, me)?;
        back(edit, inode, from, part.end).unpack()?;
        part.transfer(me.area(), from, (part.end - from) as u32, 0);
        return Ok(Source::Pages(
            next.map_or(bytes, |next| (next.start - pos) as u32),
        ));
    }
    part.require(quiet, me)?;
    let count = (part.end - pos).min(u64::from(bytes.min(STAGE_BYTES))) as u32;
    back(edit, inode, from, pos + u64::from(count)).unpack()?;
    part.transfer(me.area(), from, (pos - from) as u32, count);
    Ok(Source::Home(count))
}

/// Use the size the page cut actually reached, including a bounded partial
/// cut. All fallible backing work belongs to the same undo transaction.
#[inline(never)]
pub(crate) fn resize(
    edit: Edit,
    caller: u32,
    inode: InodeId,
    size: f64,
    ms: f64,
) -> Packed<Result<bool, Halt>> {
    Packed::new(change_size(edit, Caller::of(caller), inode, size, ms))
}

#[inline(always)]
fn change_size(edit: Edit, me: Caller, inode: InodeId, size: f64, ms: f64) -> Result<bool, Halt> {
    let old = inode.row().size().get();
    memory_files::seals::allow_size(edit.quiet(), inode, size)?;
    let part = one(
        edit.quiet(),
        inode,
        old.min(size) as u64,
        old.max(size) as u64,
    )?;
    if let Some(part) = part {
        part.require(edit.quiet(), me)?;
    }
    // A page cuts in this hold of the lock, with savepoints. Growing over a part can still be refused below, so it has none.
    let more = if part.is_some() && size > old {
        writes::resize(edit, me.process, inode, size, ms)?
    } else {
        writes::resize_far(edit, me.process, inode, size, ms)?
    };
    let Some(part) = part else { return Ok(more) };
    let now = inode.row().size().get();
    let from = (old.min(now) as u64).max(part.start);
    let end = (old.max(now) as u64).min(part.end);
    if end <= from {
        return Ok(more);
    }
    if now > old {
        back(edit, inode, from, end).unpack()?;
    }
    part.transfer(me.area(), from, (end - from) as u32, 0);
    Ok(more)
}

/// A different operation may have reused OUT since the last file step.
#[inline(always)]
pub(crate) fn begin_step(area: &Area) {
    if matches!(area.need_first().get(), crate::needs::MAPPING | TRANSFER) {
        area.need_first().put(0);
    }
}

#[inline(always)]
pub(crate) fn empty(edit: Edit, me: Caller, inode: InodeId, ms: f64) -> Result<bool, Refusal> {
    resize(edit, me.number(), inode, 0.0, ms)
        .unpack()
        .map_err(|halt| match halt {
            Halt::Refused(refusal) => refusal,
            Halt::Cold(page) => Need::Page(inode, page).note(me.area()),
        })
}
