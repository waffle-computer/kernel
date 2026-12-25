//! `write`, and the writing of files. The bytes are on the Worker's stage, and go into the file as one change. So who reads
//! meanwhile sees all of them or none, and somebody who is cut short leaves the file as it was. A longer write needs several
//! steps, and TypeScript makes those.
use crate::calls::{Behind, Caller, begin};
use crate::held::{Step, opened};
use crate::inodes::{Times, lacks_room, touch_file};
use crate::loads::ask_for;
use crate::notices::tell_open;
use crate::pages::{
    Extent, Halt, LARGEST, Spared, cut_pages, free_page, page_index, page_offset, page_to_write,
    pages_of, place_of,
};
use crate::{events, pipes, sockets};
use abi::layout::{Device, Errno, FileKind, FileType, open_flag, store, told};
use abi::{Numbered, Refusal, Reply, Stop};
use ground::bytes::Bytes;
use ground::edit::{Edit, edit_hot};
use ground::host;
use ground::ids::{HandleId, InodeId, PageId};
use ground::lock::Outside;
use ground::tables::area::STAGE_BYTES;
use ground::tables::files::File;
use ground::tables::store::{PAGE_BYTES, Place};

/// The first `bytes` of the stage go out, or as many as there is room for. More than the stage holds means that it is full, and
/// that the program has so many in all.
#[unsafe(no_mangle)]
pub extern "C" fn write(caller: u32, fd: i32, bytes: u32, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    write_from_stage(&mut outside, caller, me, fd, bytes, Step(how)).into()
}
#[inline(always)]
fn write_from_stage(
    outside: &mut Outside,
    caller: u32,
    me: Caller,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    let row = opened(me, fd, step)?.row();
    let kind = row.kind().get();
    // As a `match`, this makes the compiler want a stack for the writing of files.
    if kind != Some(FileKind::Regular) && kind != Some(FileKind::Device) {
        let bytes = bytes.min(STAGE_BYTES);
        return match Behind::of(kind) {
            Behind::Event => events::write(outside, caller, fd, bytes, step).unpack(),
            Behind::Socket => sockets::write(outside, caller, fd, bytes, step).unpack(),
            Behind::Timer | Behind::Signals | Behind::Epoll | Behind::Process => {
                Err(Errno::EINVAL.into())
            }
            _ => pipes::write(outside, me, fd, bytes, step),
        };
    }
    if step.is_later() || bytes > STAGE_BYTES {
        return Err(Refusal::NotHere.into());
    }
    if kind == Some(FileKind::Device) {
        return Ok(write_device(row, bytes)?);
    }
    write_file(outside, me, fd, bytes, step)
}
/// Bytes for a device are gone.
#[inline(always)]
fn write_device(row: &File, bytes: u32) -> Result<u32, Refusal> {
    if !row.flags().get().may_write() {
        return Err(Refusal::NotHere);
    }
    if row.aux().is(Device::Full.number()) {
        return Err(Errno::ENOSPC.into());
    }
    Ok(bytes)
}

#[inline(always)]
fn write_file(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    let ms = host::now(outside);
    let written = edit_hot(outside, me.worker, |edit| {
        let (handle, inode) = file_of(me, fd, step)?;
        let from = me.area().stage().part(0, bytes);
        write_next(edit, handle, inode, from, ms)
    });
    match written {
        Ok(count) => Ok(count),
        Err(Halt::Refused(refusal)) => Err(refusal.into()),
        Err(Halt::Cold(page)) => Err(ask_for(outside, me, fd, step, page, 1)),
        // Nobody changes a file while this has the lock.
        Err(Halt::Torn) => Err(Refusal::NotHere.into()),
    }
}
/// The file of the store that a descriptor can write.
#[inline(always)]
fn file_of(me: Caller, fd: i32, step: Step) -> Result<(HandleId, InodeId), Refusal> {
    let row = opened(me, fd, step)?.row();
    let flags = row.flags().get();
    // Nothing here waits for the disk.
    let is_usual = row.kind().is(FileKind::Regular) && flags.may_write() && !flags.saves();
    if !is_usual {
        return Err(Refusal::NotHere);
    }
    let handle = row.handle().get().ok_or(Refusal::NotHere)?;
    let inode = handle.row().inode().get().ok_or(Refusal::NotHere)?;
    if inode.is_computed() || !inode.row().mode().get().is(FileType::File) {
        return Err(Refusal::NotHere);
    }
    Ok((handle, inode))
}
/// At the position, or at the end with `O_APPEND`. The position moves in the same change.
#[inline(always)]
fn write_next(
    edit: Edit,
    opened: HandleId,
    inode: InodeId,
    from: &Bytes,
    ms: f64,
) -> Result<u32, Halt> {
    let (row, handle) = (inode.row(), opened.row());
    // The disk Worker may find room when it looks again.
    if lacks_room(row.volume().get()) {
        return Err(Refusal::NotHere.into());
    }
    let size = row.size().get();
    let start = if handle.flags().get() & open_flag::APPEND != 0 {
        size
    } else {
        handle.position().get()
    };
    let count = fitting(start, from.len());
    if count == 0 {
        return Err(Errno::EFBIG.into());
    }
    let spared = Spared::by(edit, from.len().div_ceil(PAGE_BYTES));
    edit.open(inode);
    let cleared = if start > size {
        clear_past_end(edit, inode, size, start, spared)?
    } else {
        None
    };
    let replaced = copy_in(edit, inode, from.part(0, count), start, size, spared)?;
    replaced.before(cleared).free(edit);
    let end = start + count as f64;
    edit.set_hot(handle.position(), end);
    let size = if end > size { end } else { size };
    touch_file(edit, inode, size, Times::take(edit.quiet(), ms));
    tell_open(*edit, told::WRITTEN, inode, opened);
    Ok(count)
}
/// How many of `bytes` bytes a file has place for from `start` on.
#[inline(always)]
fn fitting(start: f64, bytes: u32) -> u32 {
    let room = LARGEST - start;
    if room >= bytes as f64 {
        bytes
    } else {
        room as u32
    }
}

/// The pages that a change has put new ones in place of, the last one first. There is one more than the stage's bytes can reach:
/// the page on which the file ended.
#[derive(Clone, Copy)]
struct Replaced([Option<PageId>; Replaced::MOST]);
const _: () = assert!(STAGE_BYTES / PAGE_BYTES + 2 <= Replaced::MOST as u32);
impl Replaced {
    const MOST: usize = 4;
    const NONE: Replaced = Replaced([None; Replaced::MOST]);
    #[inline(always)]
    fn and(self, page: Option<PageId>) -> Replaced {
        let Replaced([last, second, third, _]) = self;
        if page.is_none() {
            return self;
        }
        Replaced([page, last, second, third])
    }
    /// The one that was replaced before all of these.
    #[inline(always)]
    fn before(self, page: Option<PageId>) -> Replaced {
        let Replaced([last, second, third, _]) = self;
        Replaced([last, second, third, page])
    }
    /// The last one freed is the first one taken. Like this, pages that lay in a row do so again.
    #[inline(always)]
    fn free(self, edit: Edit) {
        let Replaced([last, second, third, first]) = self;
        let free = |page: Option<PageId>| {
            if let Some(page) = page {
                free_page(edit, page);
            }
        };
        free(last);
        free(second);
        free(third);
        free(first);
    }
}
/// Within one page the bytes change where they are, with one copy. Over several, each page is a new one, so that a writer who is
/// cut short leaves the old contents whole.
#[inline(always)]
fn copy_in(
    edit: Edit,
    inode: InodeId,
    from: &Bytes,
    start: f64,
    size: f64,
    spared: Spared,
) -> Result<Replaced, Halt> {
    let mut index = page_index(start);
    let mut offset = page_offset(start, index);
    let is_alone = offset + from.len() <= PAGE_BYTES;
    let mut replaced = Replaced::NONE;
    let mut done = 0;
    while done < from.len() {
        let count = (PAGE_BYTES - offset).min(from.len() - done);
        let end = index as f64 * PAGE_BYTES as f64 + count as f64;
        let extent = Extent {
            is_alone,
            keeps_some: offset != 0 || count < PAGE_BYTES && end < size,
        };
        let old = place_of(inode.row(), index);
        let page = page_to_write(edit, inode, index, extent, spared).unpack()?;
        page.bytes()
            .part(offset, count)
            .take(from.part(done, count));
        replaced = replaced.and(replaced_by(page, old));
        done += count;
        offset = 0;
        index += 1;
    }
    Ok(replaced)
}
/// The page that was at a place before, if `page` is there now instead.
#[inline(always)]
fn replaced_by(page: PageId, old: Place) -> Option<PageId> {
    match old {
        Place::In(old) if old != page => Some(old),
        Place::In(_) | Place::Hole | Place::OnDisk => None,
    }
}
/// Bytes past the end of a file mean nothing: a write that was cut short may have left some there. So a file that grows past
/// `size` without writing right behind it clears the rest of its last page first, up to `until`. Answers the page that a new
/// one has replaced.
#[inline(always)]
fn clear_past_end(
    edit: Edit,
    inode: InodeId,
    size: f64,
    until: f64,
    spared: Spared,
) -> Result<Option<PageId>, Halt> {
    const EXTENT: Extent = Extent {
        is_alone: true,
        keeps_some: true,
    };
    let index = page_index(size);
    let offset = page_offset(size, index);
    let old = place_of(inode.row(), index);
    if offset == 0 || old == Place::Hole {
        return Ok(None);
    }
    let page = page_to_write(edit, inode, index, EXTENT, spared).unpack()?;
    let count = ((until - size) as u32).min(PAGE_BYTES - offset);
    page.bytes().part(offset, count).clear();
    Ok(replaced_by(page, old))
}

/// Whether one change could not free all pages of a file with so many bytes.
#[inline(always)]
pub fn is_long(size: f64) -> bool {
    size > (store::STEP_PAGES * store::PAGE_BYTES) as f64
}
/// Takes a file's bytes away, or of a long one as many as one change can. Answers how many pages are left.
#[inline(always)]
pub fn empty(edit: Edit, inode: InodeId, ms: f64) -> u32 {
    edit.open(inode);
    let left = cut_pages(edit, inode, pages_of(inode.row().size().get()), 0);
    let size = left as f64 * PAGE_BYTES as f64;
    touch_file(edit, inode, size, Times::take(edit.quiet(), ms));
    left
}
