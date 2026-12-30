//! Transfers use the caller's stage. The host owns the buffer and acknowledges
//! a piece only after copying the last byte. No page or stage address survives
//! a wait. Only the part holds the file open across calls.
use super::{buffers, turns};
use crate::calls::begin;
use crate::inodes::{Times, dirty_inode, has_disk_worker, lacks_room, no_room, touch_file};
use crate::loads::is_disk_gone;
use crate::needs::Need;
use crate::pages::{
    Extent, Halt, Spared, give_back, missing_map, page_to_write, pages_of, place_of, small_step,
};
use crate::reads::mark_used;
use crate::writes::{Stopped, write_edit};
use abi::layout::{Errno, MemoryObjectKind};
use abi::mappings::{MappingPages, PIECE, Pages, PartState};
use abi::{Answer, Numbered, Refusal};
use ground::bytes::Bytes;
use ground::edit::Edit;
use ground::free::Table;
use ground::host;
use ground::ids::{InodeId, MemoryObjectId, Owner};
use ground::tables::area::STAGE_BYTES;
use ground::tables::mappings::MemoryPart;
use ground::tables::store::{PAGE_BYTES, Place};

const PER_PIECE: u32 = PIECE / PAGE_BYTES;
const _: () = assert!(PIECE.is_multiple_of(PAGE_BYTES));
const _: MappingPages = mapping_pages;

/// Called after the disk Worker has stopped and its interrupted edit is undone.
/// Its buffer cannot arrive any more, even if the send had already succeeded.
pub(crate) fn lost(edit: Edit) {
    for id in MemoryObjectId::first(MemoryObjectId::MOST) {
        if !id.row().kind().is(MemoryObjectKind::Part) {
            continue;
        }
        buffers::forget(*edit, id.part(), Owner::DISK);
        turns::release(edit.quiet(), Owner::DISK, id);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn mapping_pages(
    caller: u32,
    part: u32,
    action: i32,
    first: u32,
    count: u32,
    stamp: u64,
) -> Answer {
    let (me, mut outside) = begin(caller);
    let Some(action) = Pages::from_number(action) else {
        return Refusal::from(Errno::EINVAL).into();
    };
    let ms = if action == Pages::Load {
        0.0
    } else {
        host::now(&outside)
    };
    let result = write_edit::<false, _>(&mut outside, me.worker, |edit| {
        let id = buffers::object(part)?;
        let step = Transfer::checked(edit, id, action, first, count, stamp)?;
        let outcome = match action {
            Pages::Load => step.load(edit),
            Pages::Save => step.save(edit, ms),
            Pages::Reserve => step.reserve(edit, ms),
        };
        outcome.map_err(|halt| step.stop(edit, halt).into())
    });
    match result {
        Ok(done) => Answer::from_number(done as i32),
        Err(Stopped::Halt(Halt::Refused(refusal))) => refusal.into(),
        Err(Stopped::Room(_) | Stopped::Halt(Halt::Cold(_) | Halt::Torn)) => ground::trap(),
    }
}

#[derive(Clone, Copy)]
struct Transfer {
    part: &'static MemoryPart,
    inode: InodeId,
    first: u32,
    count: u32,
    stamp: u64,
}

impl Transfer {
    #[inline(always)]
    fn checked(
        edit: Edit,
        id: MemoryObjectId,
        action: Pages,
        first: u32,
        count: u32,
        stamp: u64,
    ) -> Result<Self, Errno> {
        let row = id.part();
        let quiet = edit.quiet();
        if !turns::holds(quiet, edit.worker(), id) || !buffers::knows(quiet, row, edit.worker()) {
            return Err(Errno::EAGAIN);
        }
        let state = match action {
            Pages::Load => PartState::Ready,
            Pages::Save | Pages::Reserve => PartState::Full,
        };
        if !row.state().is(state) {
            return Err(Errno::EAGAIN);
        }
        let inode = buffers::inode(quiet, row).ok_or(Errno::EIO)?;
        let pages = row.pieces().get() * PER_PIECE;
        if first > pages || count > pages - first {
            return Err(Errno::EINVAL);
        }
        Ok(Self {
            part: row,
            inode,
            first,
            count,
            stamp,
        })
    }

    #[inline(always)]
    fn index(self) -> u32 {
        self.part.from().get() * PER_PIECE + self.first
    }

    #[inline(always)]
    fn stop(self, edit: Edit, halt: Halt) -> Refusal {
        let refusal = match halt {
            Halt::Cold(index) => Need::Page(self.inode, index).note(edit.worker().area()),
            Halt::Refused(refusal) => refusal,
            Halt::Torn => ground::trap(),
        };
        if refusal == Refusal::Needs && is_disk_gone() {
            return Errno::EIO.into();
        }
        refusal
    }

    #[inline(always)]
    fn load(self, edit: Edit) -> Result<u32, Halt> {
        let filled = self.part.filled().get();
        let end = (filled + 1) * PER_PIECE;
        if self.count == 0 {
            if self.first != end {
                return Err(Errno::EAGAIN.into());
            }
            edit.set(self.part.filled(), filled + 1);
            if self.part.pieces().is(filled + 1) {
                edit.set(self.part.state(), PartState::Full);
            }
            return Ok(0);
        }
        if self.first < filled * PER_PIECE || self.first + self.count > end {
            return Err(Errno::EAGAIN.into());
        }
        if self.count > STAGE_BYTES / PAGE_BYTES {
            return Err(Errno::EINVAL.into());
        }
        let stage = edit.worker().area().stage();
        for offset in 0..self.count {
            let to = stage.part(offset * PAGE_BYTES, PAGE_BYTES);
            let index = self.index() + offset;
            // Keep a resident prefix even if the cache cannot hold both pages.
            match self.read_page(index, to) {
                Err(Halt::Cold(_)) if offset > 0 => return Ok(offset),
                result => result?,
            }
        }
        Ok(self.count)
    }

    #[inline(always)]
    fn read_page(self, index: u32, to: &Bytes) -> Result<(), Halt> {
        let row = self.inode.row();
        let live = live_bytes(self.inode, index);
        if live == 0 {
            to.clear();
            return Ok(());
        }
        match place_of(row, index) {
            Place::OnDisk => return Err(Halt::Cold(index)),
            Place::Hole if !row.aux().is(0) => return Err(Errno::EIO.into()),
            Place::Hole => to.clear(),
            Place::In(page) => {
                to.take(page.bytes().part(0, live));
                to.part(live, PAGE_BYTES - live).clear();
                if has_disk_worker() {
                    mark_used(page);
                }
            }
        }
        Ok(())
    }

    #[inline(always)]
    fn save(self, edit: Edit, ms: f64) -> Result<u32, Halt> {
        let saved = self.part.saved();
        if self.stamp > self.part.brings().load_long() {
            return Err(Errno::EINVAL.into());
        }
        if self.count == 0 {
            if self.first != self.part.pieces().get() * PER_PIECE {
                return Err(Errno::EINVAL.into());
            }
            // A later pass may already have finished while this one waited.
            edit.set(saved, saved.get().max(self.stamp));
            return Ok(0);
        }
        if self.count != 1 {
            return Err(Errno::EINVAL.into());
        }
        let inode = self.inode;
        let index = self.index();
        let live = live_bytes(inode, index);
        if live == 0 || self.stamp <= saved.get() {
            return Ok(self.count);
        }
        let from = edit.worker().area().stage().part(0, live);
        let row = inode.row();
        let old = place_of(row, index);
        edit.open(inode);
        let extent = Extent {
            is_alone: true,
            keeps_some: false,
        };
        let page = page_to_write(edit, inode, index, extent, Spared::by(edit, 1)).unpack()?;
        page.bytes().take(from);
        if let Place::In(before) = old
            && before != page
        {
            give_back(edit, before);
        }
        touch_file(
            edit,
            inode,
            row.size().get(),
            Times::take(edit.quiet(), ms),
            None,
        );
        Ok(self.count)
    }

    #[inline(always)]
    fn reserve(self, edit: Edit, ms: f64) -> Result<u32, Halt> {
        if self.count == 0 {
            return Err(Errno::EINVAL.into());
        }
        let inode = self.inode;
        let row = inode.row();
        let limit = (self.part.from().get() + self.part.pieces().get()) * PER_PIECE;
        let end = pages_of(row.size().get()).min(limit);
        let stamp = (u64::from(end) << u32::BITS) | u64::from(inode.losses().get());
        if self.first != 0 && self.stamp != stamp {
            return Err(Errno::EAGAIN.into());
        }
        if !row.aux().is(0) {
            return Err(Errno::EIO.into());
        }
        let count = self.count.min(small_step().max(1));
        let start = self.index();
        let stop = end.min(start + count);
        let spared = Spared::by(edit, count);
        let mut added = false;
        for index in start..stop {
            if missing_map(row, index).is_some() {
                return Err(Halt::Cold(index));
            }
            if place_of(row, index) != Place::Hole {
                continue;
            }
            if lacks_room(row.volume().get()) {
                return Err(no_room(edit, row.volume().get(), 0).into());
            }
            edit.open(inode);
            let zero = Extent {
                is_alone: false,
                keeps_some: true,
            };
            page_to_write(edit, inode, index, zero, spared).unpack()?;
            added = true;
        }
        // An allocator may otherwise undo backing on which we now rely.
        if added || start < end && stop == end {
            edit.open(inode);
            edit.set(row.contents(), Times::take(edit.quiet(), ms).latest);
            dirty_inode(edit, inode);
        }
        edit.worker().area().stage().put_long(0, stamp);
        Ok(count)
    }
}

#[inline(always)]
fn live_bytes(inode: InodeId, index: u32) -> u32 {
    let start = f64::from(index) * f64::from(PAGE_BYTES);
    ((inode.row().size().get() - start) as u32).min(PAGE_BYTES)
}
