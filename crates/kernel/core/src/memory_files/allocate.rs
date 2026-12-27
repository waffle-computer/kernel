//! Reserve real pages only for holes. An existing page can stay on disk.
//! Work backwards so the new size is published once, under the same lock
//! as the grow-seal check. A later truncate wins over the remaining steps.
use super::seals;
use crate::calls::{Caller, begin};
use crate::held::{Step, hold, opened};
use crate::inodes::{Times, lacks_room, no_room, touch_file};
use crate::loads::stop_of;
use crate::notices::tell_open;
use crate::pages::{
    Extent, Halt, LARGEST, Spared, give_back, missing_map, page_index, page_to_write, pages_of,
    place_of, small_step,
};
use crate::writes::{clear_past_end, target_of};
use abi::Reply;
use abi::layout::{Errno, FileKind, told};
use ground::edit::{Edit, edit};
use ground::host;
use ground::ids::InodeId;
use ground::tables::store::Place;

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
    seals::allow_size(edit.quiet(), inode, size)?;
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
