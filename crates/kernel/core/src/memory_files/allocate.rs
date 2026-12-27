//! Reserve real pages only for holes. An existing page can stay on disk.
//! Work backwards so the new size is published once, under the same lock
//! as the grow-seal check. A later truncate wins over the remaining steps.
use super::seals;
use crate::calls::{Caller, begin};
use crate::held::{Step, hold, opened};
use crate::inodes::{Times, has_disk_worker, lacks_room, no_room, touch_file};
use crate::loads::stop_of;
use crate::notices::tell_open;
use crate::pages::{
    DIRECT, Extent, Halt, LARGEST, Spared, after_a_save, give_back, is_memory_spent, may_have_more,
    missing_map, page_index, page_to_write, pages_left, pages_of, place_of, small_step,
};
use crate::writes::{clear_past_end, target_of};
use abi::layout::{Errno, FileKind, told};
use abi::{Refusal, Reply};
use ground::edit::{Edit, edit};
use ground::host;
use ground::ids::InodeId;
use ground::tables::store::{PAGE_WORDS, Place, head};

#[unsafe(no_mangle)]
pub extern "C" fn allocate(
    caller: u32,
    fd: i32,
    offset: i64,
    length: i64,
    before: u32,
    how: u32,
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
        let old = inode.row().size().get();
        let first = page_index(offset as f64);
        let until = if before == 0 {
            pages_of(end)
        } else {
            before.min(pages_of(old))
        };
        let from = first.max(until.saturating_sub(small_step()));
        let size = if before == 0 && end > old { end } else { old };
        seals::allow_size(edit.quiet(), inode, size)?;
        if size > old && from > first {
            let volume = inode.row().volume().get();
            check_growth(edit, volume, first, pages_of(old), until)?;
        }
        reserve(edit, me, inode, from, until, size, ms)?;
        if from > first {
            hold(*edit, me, file);
            return Ok(from);
        }
        tell_open(*edit, told::WRITTEN, inode, target.handle);
        Ok(0)
    });
    result
        .map_err(|halt| stop_of(halt, &mut outside, me, fd, step))
        .into()
}

/// Before committing the first step, reject growth that cannot fit even
/// if every page inside the old file already exists. Only the new part
/// of the range counts, so a large offset does not charge for the gap.
#[inline(never)]
fn check_growth(edit: Edit, volume: i32, first: u32, old: u32, until: u32) -> Result<(), Refusal> {
    let double = DIRECT + PAGE_WORDS;
    let from = first.max(old);
    let mut needed = until.saturating_sub(from);
    if until > DIRECT && from < double && old <= DIRECT {
        needed += 1;
    }
    if until > double {
        // The outer map and the inner maps that could not have existed before.
        needed += u32::from(old <= double);
        let earlier = old.saturating_sub(double).div_ceil(PAGE_WORDS);
        let skipped = first.saturating_sub(double) / PAGE_WORDS;
        needed += (until - double).div_ceil(PAGE_WORDS) - earlier.max(skipped);
    }
    let pages = needed as i32;
    if !has_disk_worker() && pages > head().pages_left().get() {
        return Err(Errno::ENOSPC.into());
    }
    if pages <= pages_left(volume) {
        return Ok(());
    }
    if is_memory_spent(volume, pages - 1) && may_have_more(volume, pages - 1) {
        return Err(after_a_save(edit));
    }
    Err(Errno::ENOSPC.into())
}

#[inline(always)]
fn reserve(
    edit: Edit,
    me: Caller,
    inode: InodeId,
    from: u32,
    until: u32,
    size: f64,
    ms: f64,
) -> Result<(), Halt> {
    const ZERO: Extent = Extent {
        is_alone: false,
        keeps_some: true,
    };
    let row = inode.row();
    let volume = row.volume().get();
    if !row.aux().is(0) {
        return Err(Errno::EIO.into());
    }
    if lacks_room(volume) {
        return Err(no_room(edit, volume, 0).into());
    }
    edit.open(inode);
    let spared = Spared::by(edit, until.saturating_sub(from));
    let old = row.size().get();
    for index in from..until {
        if missing_map(row, index).is_some() {
            return Err(Halt::Cold(index));
        }
        if place_of(row, index) == Place::Hole {
            page_to_write(edit, inode, index, ZERO, spared).unpack()?;
        }
    }
    if size > old
        && let Some(page) = clear_past_end(edit, inode, old, size, spared)?
    {
        give_back(edit, page);
    }
    touch_file(
        edit,
        inode,
        size,
        Times::take(edit.quiet(), ms),
        Some(me.process),
    );
    Ok(())
}
