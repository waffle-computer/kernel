//! Reserve real pages for holes. Only the last batch may publish the new
//! length. Earlier batches stay in the indirect maps, where truncate and
//! final release can find them even if the caller disappears.
use super::seals;
use super::space::Space;
use crate::calls::{Caller, begin};
use crate::held::{Step, hold, opened};
use crate::inodes::{Times, dirty_inode, lacks_room, no_room, touch_file};
use crate::loads::stop_of;
use crate::mappings::access;
use crate::names::next_to_free;
use crate::notices::tell_open;
use crate::pages::{
    DIRECT, DOUBLE, Extent, Halt, LARGEST, Spared, first_of_map, give_back, missing_map,
    note_reserved, page_index, page_to_write, pages_of, place_of, small_step, word_of,
};
use crate::room::with_room;
use crate::writes::{Stopped, clear_past_end, target_of};
use abi::allocation::{ADDED, AVAILABLE, CONTENTS, LOSSES, NEEDED, NEW_MAPS};
use abi::layout::{Durable, Errno, FileKind, store, told};
use abi::{Refusal, Reply};
use ground::edit::Edit;
use ground::host;
use ground::ids::InodeId;
use ground::tables::store::{PAGE_BYTES, Place, head};

// The cursor counts down once for the scan and once for the reservation.
const COUNTING: u32 = 1 << 31;
// A shared budget can change at commit. Allow one fresh scan on a
// stale refusal. A phase with no page number starts at the end again.
const RECOUNTING: u32 = COUNTING >> 1;
pub(super) const PAGE_NUMBER: u32 = RECOUNTING - 1;
const _: () = assert!(LARGEST <= PAGE_NUMBER as f64 * PAGE_BYTES as f64);
const _: () = assert!(store::WRITE_PAGES <= u64::BITS as i32);

#[unsafe(no_mangle)]
pub extern "C" fn allocate(
    caller: u32,
    fd: i32,
    offset: i64,
    length: i64,
    before: u32,
    how: u32,
    needed: u64,
    contents: i64,
    losses: u32,
    available: u64,
) -> Reply {
    let (me, mut outside) = begin(caller);
    access::begin_step(me.area());
    let ms = host::now(&outside);
    let step = Step(how);
    let result = with_room::<false, _, _>(&mut outside, me.worker, |edit| {
        let file = opened(me, fd, step)?;
        let row = file.row();
        if offset < 0 || length <= 0 {
            return Err(Errno::EINVAL.into());
        }
        if !row.flags().get().may_write() {
            return Err(Errno::EBADF.into());
        }
        if row.kind().is(FileKind::PipeWrite) || row.kind().is(FileKind::Fifo) {
            return Err(Errno::ESPIPE.into());
        }
        if !row.kind().is(FileKind::Regular) {
            return Err(Errno::ENODEV.into());
        }
        let end = offset.checked_add(length).ok_or(Errno::EFBIG)? as f64;
        if end > LARGEST {
            return Err(Errno::EFBIG.into());
        }
        let target = target_of(Some(edit.quiet()), me, fd, step)?;
        let inode = target.inode;
        let request = Request {
            inode,
            first: page_index(offset as f64),
            end,
            ms,
        };
        let progress = Progress {
            cursor: before,
            needed: Space::unpack(needed),
            contents,
            losses,
            available: Space::unpack(available),
        };
        let next = request.advance(edit, me, progress)?;
        if next != 0 {
            hold(*edit, me, file);
            return Ok(next);
        }
        tell_open(*edit, told::WRITTEN, inode, target.handle);
        Ok(0)
    });
    result
        .map_err(|stop| match stop {
            Stopped::Halt(halt) => stop_of(halt, &mut outside, me, fd, step),
            // Unlike a write, an allocation cannot return a shorter count.
            Stopped::Room(_) => Errno::ENOSPC.into(),
        })
        .into()
}

#[derive(Clone, Copy)]
struct Request {
    inode: InodeId,
    first: u32,
    end: f64,
    ms: f64,
}

/// The bridge keeps this snapshot across lock holds and disk waits.
struct Progress {
    cursor: u32,
    needed: Space,
    contents: i64,
    losses: u32,
    available: Space,
}

impl Progress {
    #[inline(always)]
    fn more(self, me: Caller, added: u64, maps: u32) -> u32 {
        let stage = me.area().stage();
        stage.put_long(NEEDED, self.needed.pack());
        stage.put_long(CONTENTS, self.contents as u64);
        stage.put_long(ADDED, added);
        stage.put_long(NEW_MAPS, u64::from(maps));
        stage.put_long(LOSSES, u64::from(self.losses));
        stage.put_long(AVAILABLE, self.available.pack());
        self.cursor
    }
}

impl Request {
    #[inline(always)]
    fn advance(self, edit: Edit, me: Caller, mut progress: Progress) -> Result<u32, Halt> {
        let row = self.inode.row();
        let volume = row.volume().get();
        let size = row.size().get().max(self.end);
        seals::allow_size(edit.quiet(), self.inode, size)?;
        if !row.aux().is(0) {
            return Err(Errno::EIO.into());
        }
        if lacks_room(volume) {
            return Err(no_room(edit, volume, 0).into());
        }

        let end = pages_of(self.end);
        let losses = self.inode.losses().get();
        let stamp = row.contents().get();
        let recount = progress.cursor == RECOUNTING;
        if progress.cursor == 0 || progress.losses != losses || recount {
            // Let with_room reclaim each batch under a separate lock.
            // A budget sampled before that can reject a fit after a write.
            if next_to_free(*edit).is_some() {
                return Err(Errno::ENOSPC.into());
            }
            let phase = if recount { RECOUNTING } else { COUNTING };
            progress = Progress {
                cursor: end | phase,
                needed: Space::default(),
                contents: stamp,
                losses,
                available: Space::available(volume),
            };
        }
        let phase = progress.cursor & !PAGE_NUMBER;
        let counting = phase != 0;
        if counting {
            let until = progress.cursor & PAGE_NUMBER;
            let left = progress.needed.count(row, self.first, until, end)?;
            if left > self.first {
                progress.cursor = left | phase;
                return Ok(progress.more(me, 0, 0));
            }
            progress.cursor = end;
        }

        // Without a loss, writes can only fill holes. A stale count can
        // rule out a fit at the start, but cannot price the remaining work.
        if stamp == progress.contents {
            progress.needed.check(edit, volume)?;
            if counting && progress.needed.pages == 0 {
                progress.cursor = self.first;
            }
        } else {
            if counting && !progress.needed.fits(volume, progress.available) {
                // A save may have freed room while a writer paid for a
                // counted hole. Neither the demand nor the budget is current.
                let checked = progress.needed.check(edit, volume);
                if phase == COUNTING
                    && matches!(checked, Err(Refusal::Errno(Errno::ENOSPC)))
                    && head().durable().is(Durable::Worker)
                {
                    progress.cursor = RECOUNTING;
                    return Ok(progress.more(me, 0, 0));
                }
                checked?;
            }
            // page_to_write checks each live hole under the lock.
            progress.needed = Space::default();
        }
        self.reserve_batch(edit, me, progress, size)
    }

    #[inline(always)]
    fn reserve_batch(
        self,
        edit: Edit,
        me: Caller,
        mut progress: Progress,
        size: f64,
    ) -> Result<u32, Halt> {
        let until = progress.cursor;
        let from = until.saturating_sub(small_step().max(DIRECT));
        if from <= self.first {
            self.reserve(edit, me, self.first, until, size)?;
            return Ok(0);
        }

        // Keep a batch within one leaf map. Its new entries fit one mask.
        let row = self.inode.row();
        let old = row.size().get();
        let from = from.max(first_of_map(until - 1));
        if missing_map(row, from).is_some() {
            return Err(Halt::Cold(from));
        }
        let outer = from >= DOUBLE && row.double().is(Place::Hole);
        let maps = u32::from(word_of(row, from).is_none()) + u32::from(outer);
        let added = self.reserve(edit, me, from, until, old)?;
        let space = &mut progress.needed;
        space.pages = space.pages.saturating_sub(added.count_ones());
        space.maps = space.maps.saturating_sub(maps);
        progress.cursor = from;
        progress.contents = row.contents().get();
        Ok(progress.more(me, added, maps))
    }

    #[inline(always)]
    fn reserve(
        self,
        edit: Edit,
        me: Caller,
        from: u32,
        until: u32,
        size: f64,
    ) -> Result<u64, Halt> {
        const ZERO: Extent = Extent {
            is_alone: false,
            keeps_some: true,
        };
        let inode = self.inode;
        let row = inode.row();
        edit.open(inode);
        let spared = Spared::by(edit, until - from);
        let old = row.size().get();
        let mut added = 0;
        if from != self.first {
            note_reserved(edit, row);
        }
        for index in from..until {
            if missing_map(row, index).is_some() {
                return Err(Halt::Cold(index));
            }
            if place_of(row, index) != Place::Hole {
                continue;
            }
            page_to_write(edit, inode, index, ZERO, spared).unpack()?;
            added |= 1 << (index - from);
        }
        if from == self.first && size > old {
            // The gap is all of what this shows. It has no bytes of its own.
            access::write(edit, me, inode, size, 0)?;
        }
        if size > old
            && let Some(page) = clear_past_end(edit, inode, old, size, spared)?
        {
            give_back(edit, page);
        }
        if from == self.first {
            touch_file(
                edit,
                inode,
                size,
                Times::take(edit.quiet(), self.ms),
                Some(me.process),
            );
        } else if added != 0 {
            // Another allocator can no longer rely on its count or undo
            // an earlier batch after we have changed the map.
            edit.set(row.contents(), Times::take(edit.quiet(), self.ms).latest);
            dirty_inode(edit, inode);
        }
        Ok(added)
    }
}
