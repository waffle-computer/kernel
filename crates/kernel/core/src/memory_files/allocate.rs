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
use crate::writes::{clear_past_end, target_of};
use abi::Reply;
use abi::allocation::{ADDED, CONTENTS, NEEDED, NEW_MAPS};
use abi::layout::{Errno, FileKind, store, told};
use ground::edit::{Edit, edit};
use ground::host;
use ground::ids::InodeId;
use ground::tables::store::Place;

// A page number always fits below this bit. A counting step has not yet
// taken any pages. The first allocation step starts at the end again.
const COUNTING: u32 = 1 << 31;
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
    let result = edit(&mut outside, me.worker, |edit| {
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
        .map_err(|halt| stop_of(halt, &mut outside, me, fd, step))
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
        seals::allow_size(edit.quiet(), self.inode, old.max(self.end))?;
        if !row.aux().is(0) {
            return Err(Errno::EIO.into());
        }
        if lacks_room(volume) {
            return Err(no_room(edit, volume, 0).into());
        }

        // A write or truncate between steps invalidates the count. Start
        // again from the current map, keeping all the pages now in it.
        let end = pages_of(self.end);
        let fresh = before == 0 || !row.contents().is(contents);
        let mut until = if fresh { end } else { before & !COUNTING };
        let mut space = if fresh {
            Space::default()
        } else {
            Space::unpack(needed)
        };
        if fresh || before & COUNTING != 0 {
            let left = space.count(row, self.first, until, end)?;
            if left > self.first {
                return Ok(self.more(me, left | COUNTING, space, 0, 0));
            }
            until = end;
        }
        space.check(edit, volume)?;
        if space.data == 0 {
            until = self.first;
        }
        let from = until.saturating_sub(small_step().max(DIRECT));
        if from <= self.first {
            self.reserve(edit, me, self.first, until, old.max(self.end))?;
            return Ok(0);
        }

        // Keep a batch within one leaf map. Its new entries fit one mask.
        let from = from.max(first_of_map(until - 1));
        if missing_map(row, from).is_some() {
            return Err(Halt::Cold(from));
        }
        let outer = from >= DOUBLE && row.double().is(Place::Hole);
        let maps = u32::from(word_of(row, from).is_none()) + u32::from(outer);
        let added = self.reserve(edit, me, from, until, old)?;
        space.data -= added.count_ones();
        space.maps -= maps;
        Ok(self.more(me, from, space, added, maps))
    }

    #[inline(always)]
    fn more(self, me: Caller, next: u32, space: Space, added: u64, maps: u32) -> u32 {
        let stage = me.area().stage();
        stage.put_long(NEEDED, space.pack());
        stage.put_long(CONTENTS, self.inode.row().contents().get() as u64);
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
            // Another allocation must recount. A batch that only sees
            // existing pages must not force its peers to start again.
            edit.set(row.contents(), Times::take(edit.quiet(), self.ms).latest);
            dirty_inode(edit, inode);
        }
        Ok(added)
    }
}
