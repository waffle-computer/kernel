//! Reserve real pages for holes. Only the last batch may publish the new
//! length. Earlier batches stay in the indirect maps, where truncate and
//! final release can find them even if the caller disappears.
use super::seals;
use super::space::Space;
use crate::calls::{Caller, begin};
use crate::held::{Step, hold, opened};
use crate::inodes::{Times, dirty_inode, lacks_room, no_room, touch_file};
use crate::loads::stop_of;
use crate::notices::tell_open;
use crate::pages::{
    DIRECT, DOUBLE, Extent, Halt, LARGEST, Spared, first_of_map, give_back, missing_map,
    page_index, page_to_write, pages_of, place_of, small_step, word_of,
};
use crate::writes::{Stopped, clear_past_end, target_of, write_edit};
use abi::Reply;
use abi::allocation::{ADDED, CONTENTS, NEEDED, NEW_MAPS};
use abi::layout::{Errno, FileKind, store, told};
use ground::edit::Edit;
use ground::host;
use ground::ids::InodeId;
use ground::tables::store::Place;

// The cursor counts down once for the scan and once for the reservation.
const COUNTING: u32 = 1 << 31;
// After the file has reached the requested length, a later truncate wins.
const KEEP_SIZE: u32 = 1 << 30;
// A failed count may be stale. Give it one more pass, even under a steady writer.
const RECHECK: u32 = 1 << 29;
pub(super) const PAGE_NUMBER: u32 = RECHECK - 1;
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
) -> Reply {
    let (me, mut outside) = begin(caller);
    let ms = host::now(&outside);
    let step = Step(how);
    let result = write_edit::<false, _>(&mut outside, me.worker, |edit| {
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
        let target = target_of(me, fd, step)?;
        let inode = target.inode;
        let request = Request {
            inode,
            first: page_index(offset as f64),
            end,
            ms,
        };
        let next = request.advance(edit, me, before, needed, contents)?;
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

impl Request {
    #[inline(always)]
    fn advance(
        self,
        edit: Edit,
        me: Caller,
        before: u32,
        needed: u64,
        contents: i64,
    ) -> Result<u32, Halt> {
        let row = self.inode.row();
        let volume = row.volume().get();
        let old = row.size().get();
        let end = pages_of(self.end);
        let counting = before == 0 || before & COUNTING != 0;
        let stamp = row.contents().get();
        let changed = before != 0 && stamp != contents;
        // A growth step has already backed the last page, even beyond EOF.
        // Only a truncate can turn that page back into a hole.
        let cut = !counting && changed && place_of(row, end - 1) == Place::Hole;
        let keep_size = before & KEEP_SIZE != 0 || old >= self.end || cut;
        let size = if keep_size { old } else { self.end };
        seals::allow_size(edit.quiet(), self.inode, size)?;
        if !row.aux().is(0) {
            return Err(Errno::EIO.into());
        }
        if lacks_room(volume) {
            return Err(no_room(edit, volume, 0).into());
        }

        let mut until = if before == 0 {
            end
        } else {
            before & PAGE_NUMBER
        };
        let mut space = Space::unpack(needed);
        if counting {
            let left = space.count(row, self.first, until, end)?;
            if left > self.first {
                // Keep the stamp from the start of the scan across every step.
                let start = if before == 0 { stamp } else { contents };
                let next = left | COUNTING | (before & RECHECK);
                return Ok(Self::more(me, next, space, start, 0, 0));
            }
            until = end;
        }
        if keep_size && !counting {
            until = until.min(pages_of(old));
            if until <= self.first {
                return Ok(0);
            }
        }
        if (counting || !changed)
            && let Err(reason) = space.check(edit, volume)
        {
            // A peer may have paid for a hole we already counted. Recheck
            // before refusing, but never wait for a whole scan without writes.
            if counting && changed && before & RECHECK == 0 {
                let next = end | COUNTING | RECHECK;
                return Ok(Self::more(me, next, Space::default(), stamp, 0, 0));
            }
            return Err(reason.into());
        }
        if changed {
            // A peer can fill holes or truncate. From here on page_to_write
            // checks actual demand under the lock for each batch.
            space = Space::default();
        } else if counting && space.data == 0 {
            until = self.first;
        }
        self.reserve_batch(edit, me, until, size, space)
    }

    #[inline(always)]
    fn reserve_batch(
        self,
        edit: Edit,
        me: Caller,
        until: u32,
        size: f64,
        mut space: Space,
    ) -> Result<u32, Halt> {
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
        space.data = space.data.saturating_sub(added.count_ones());
        space.maps = space.maps.saturating_sub(maps);
        let next = if size == old { from | KEEP_SIZE } else { from };
        Ok(Self::more(
            me,
            next,
            space,
            row.contents().get(),
            added,
            maps,
        ))
    }

    #[inline(always)]
    fn more(me: Caller, next: u32, space: Space, contents: i64, added: u64, maps: u32) -> u32 {
        let stage = me.area().stage();
        stage.put_long(NEEDED, space.pack());
        stage.put_long(CONTENTS, contents as u64);
        stage.put_long(ADDED, added);
        stage.put_long(NEW_MAPS, u64::from(maps));
        next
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
