//! Choose a source under the lock that protects the page operation. A mapping
//! need rolls back the step. The same call after taking Busy repeats the file
//! lookup and recomputes the position, the size and the range.
use super::backing::back;
use super::resize;
use super::{CREATING, UPGRADING, turns};
use crate::calls::Caller;
use crate::cuts::end_charged;
use crate::memory_files::{self, seals};
use crate::needs::{Need, TRANSFER};
use crate::pages::{Halt, Spared, give_back, page_index, pages_of};
use crate::writes;
use abi::Refusal;
use abi::layout::{Errno, MemoryObjectKind, mode_flag};
use abi::mappings::{Goal, PIECE, PartState, flags};
use ground::Cut;
use ground::edit::Edit;
use ground::free::Table;
use ground::ids::{InodeId, MemoryMapId, MemoryObjectId};
use ground::lock::Quiet;
use ground::packed::Packed;
use ground::tables::area::{Area, STAGE_BYTES};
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
    pub(super) fn require(self, quiet: Quiet, me: Caller) -> Result<(), Refusal> {
        if !self.held(quiet, me)? {
            return Err(Need::Mapping(self.id).note(me.area()));
        }
        Ok(())
    }

    /// Whether somebody can store there without a call, or can once a change
    /// that has begun is done. That one may have charged its pages already.
    #[inline(always)]
    pub(super) fn is_writable(self, _: Quiet) -> bool {
        const COMING: u32 = CREATING | UPGRADING;
        let mut next = self.id.part().maps().get();
        for _ in 0..MemoryMapId::MOST {
            let Some(id) = next else { return false };
            let bits = id.row().flags().load();
            if bits & flags::WRITABLE != 0 || bits & flags::MAY_WRITE != 0 && bits & COMING != 0 {
                return true;
            }
            next = id.row().next_of_part().get();
        }
        false
    }

    /// OUT[0] is the page's order cursor. The host consumes this tag and the
    /// other three words only on success, before it releases Busy or yields.
    #[inline(always)]
    pub(super) fn transfer(self, area: &Area, from: u64, zeros: u32, bytes: u32) {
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

/// Whether a home has this byte, and not only the page.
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

/// Bytes of a write need their pages, whoever maps them.
#[inline(never)]
fn back_bytes(edit: Edit, inode: InodeId, from: u64, end: u64) -> Packed<Result<(), Halt>> {
    let (first, until) = (page_index(from as f64), pages_of(end as f64));
    edit.open(inode);
    let spared = Spared::by(edit, until - first);
    for index in first..until {
        if let Err(halt) = back(edit, inode, index, spared) {
            return Packed::new(Err(halt));
        }
    }
    Packed::new(Ok(()))
}

/// The last page can have bytes of another file behind the end. They would
/// show if the Worker is gone before the bytes of the write are in the home.
#[inline(never)]
fn clear_tail(edit: Edit, inode: InodeId) -> Packed<Result<(), Halt>> {
    let size = inode.row().size().get();
    let cleared = writes::clear_past_end(edit, inode, size, size, Spared::by(edit, 1));
    Packed::new(cleared.map(|replaced| {
        if let Some(page) = replaced {
            give_back(edit, page);
        }
    }))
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
    let quiet = edit.quiet();
    let next = first(quiet, inode, pos, pos + u64::from(bytes))?;
    let home = next.filter(|part| part.start <= pos);
    let end = home.map_or(pos, |part| {
        part.end.min(pos + u64::from(bytes.min(STAGE_BYTES)))
    });
    // Behind a gap every home is clear before the file is longer, and that of
    // the bytes too: they come into it after this edit.
    if pos > old && first(quiet, inode, old, end)?.is_some() {
        if !resize::is_prepared(quiet, me.area(), inode, end)? {
            resize::ask(me.area(), inode, Goal::Gap, end as f64);
            return Err(Refusal::Needs.into());
        }
        // With this edit the pages that were charged for it are in the file. A
        // write that has got shorter leaves some to the end of its call.
        if pages_of(end as f64) >= me.area().need_count().get() {
            end_charged(*edit, me.thread, inode);
        }
    }
    let Some(part) = home else {
        let count = next.map_or(bytes, |part| (part.start - pos) as u32);
        return Ok(Source::Pages(count));
    };
    part.require(quiet, me)?;
    back_bytes(edit, inode, pos, end).unpack()?;
    if pos <= old && end > old {
        clear_tail(edit, inode).unpack()?;
    }
    let count = (end - pos) as u32;
    part.transfer(me.area(), pos, 0, count);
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
    let quiet = edit.quiet();
    seals::allow_size(quiet, inode, size)?;
    let (low, high) = (old.min(size) as u64, old.max(size) as u64);
    let Some(part) = first(quiet, inode, low, high)? else {
        return writes::resize_far(edit, me.process, inode, size, ms);
    };
    // A longer file shows a home only after that is clear, and a Worker can be
    // gone between the edit and the transfer.
    if size > old || first(quiet, inode, part.end, high)?.is_some() {
        resize::ask(me.area(), inode, Goal::Size, size);
        return Ok(true);
    }
    part.require(quiet, me)?;
    // A page cuts in this hold of the lock, with savepoints. Nothing can be refused after it.
    let more = writes::resize_far(edit, me.process, inode, size, ms)?;
    let from = (inode.row().size().get() as u64).max(part.start);
    let end = high.min(part.end);
    if from < end {
        part.transfer(me.area(), from, (end - from) as u32, 0);
    }
    Ok(more)
}

/// A different operation may have reused OUT since the last file step.
#[inline(always)]
pub(crate) fn begin_step(area: &Area) {
    resize::next_call(area);
    if matches!(area.need_first().get(), crate::needs::MAPPING | TRANSFER) {
        area.need_first().put(0);
    }
}

#[inline(always)]
pub(crate) fn empty(edit: Edit, me: Caller, inode: InodeId, ms: f64) -> Result<bool, Refusal> {
    let more = resize(edit, me.number(), inode, 0.0, ms)
        .unpack()
        .map_err(|halt| match halt {
            Halt::Refused(refusal) => refusal,
            Halt::Cold(page) => Need::Page(inode, page).note(me.area()),
        })?;
    // The `truncate` that goes on with the open file asks for it again.
    resize::forget(me.area());
    Ok(more)
}

pub(crate) use resize::{RESIZE, goes_on, once_more};

/// The host settles this need without the disk. It is no lack of space, and a
/// loan of pages stays until the host has to wait.
#[inline(always)]
pub(crate) fn is_for_host(area: &Area) -> bool {
    matches!(
        area.need_first().get(),
        crate::needs::MAPPING | resize::RESIZE
    )
}
