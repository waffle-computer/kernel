//! `write`, and the writing of files. The bytes are on the Worker's stage, and go into the file as one change. So who reads
//! meanwhile sees all of them or none, and somebody who is cut short leaves the file as it was. A longer write needs several
//! steps, and TypeScript makes those.
use crate::calls::{Behind, Caller, Given, begin, with_paths};
use crate::files::find;
use crate::held::{Step, keep, opened};
use crate::inodes::{Times, lacks_room, touch_file};
use crate::loads::ask_for;
use crate::names::unwatched;
use crate::pages::{
    Extent, Halt, LARGEST, Spared, cut_pages, free_page, page_index, page_offset, page_to_write,
    pages_of, place_of,
};
use crate::pipes::{self, End};
use crate::stat::Head64;
use crate::terminals;
use abi::layout::{Device, Errno, FileKind, FileType, may, open_flag, store, told};
use abi::{Answer, Numbered, Refusal, Reply, Stop};
use core::arch::wasm32::v128;
use ground::bytes::Bytes;
use ground::edit::{Edit, edit, edit_hot};
use ground::host;
use ground::ids::{FileId, InodeId, PageId};
use ground::lock::Outside;
use ground::tables::area::STAGE_BYTES;
use ground::tables::files::File;
use ground::tables::store::{Handle, PAGE_BYTES, Place, head};

/// The first `bytes` of the stage go out, or as many as there is room for. More than the stage holds means that it is full, and
/// that the program has so many in all. They go to `place`, as `pwrite` wants it, or where the position of the open file is when
/// that is below 0. With `O_APPEND` it is always the end, as on Linux.
#[unsafe(no_mangle)]
pub extern "C" fn write(caller: u32, fd: i32, place: f64, bytes: u32, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    let (step, spot) = (Step(how), Spot(place));
    let file = match opened(me, fd, step) {
        Ok(file) => file,
        Err(refusal) => return Err::<u32, Refusal>(refusal).into(),
    };
    // Not a `match`: of many arms the compiler takes each for a rare one, and leaves the change of a file out of this function.
    let kind = file.row().kind().get();
    if kind == Some(FileKind::Regular) || kind == Some(FileKind::Device) {
        return write_stored(&mut outside, me, file, fd, spot, bytes, step).into();
    }
    if !spot.is_position() {
        return Err::<u32, Refusal>(place_refused(file.row())).into();
    }
    if kind == Some(FileKind::Tty) || kind == Some(FileKind::Master) {
        return terminals::write(caller, fd, bytes, step);
    }
    pipes::write(&mut outside, me, fd, bytes.min(STAGE_BYTES), step).into()
}
/// `pwrite` on something without places.
fn place_refused(row: &File) -> Refusal {
    match Behind::of(row.kind().get()) {
        Behind::Pipe(End::Write) | Behind::Terminal | Behind::Tty | Behind::Master
            if row.flags().get().may_write() =>
        {
            Errno::ESPIPE.into()
        }
        _ => Refusal::NotHere,
    }
}
/// Where a write goes. It stays one number until somebody needs to know: with an `Option` from the start, the compiler makes two
/// copies of all that follows, and what the change under the lock needs goes over a stack.
#[derive(Clone, Copy)]
pub struct Spot(pub f64);
impl Spot {
    /// It goes where the position of the open file is, and moves that.
    #[inline(always)]
    pub fn is_position(self) -> bool {
        self.0 < 0.0
    }
    /// Where it begins in a file whose handle this is, without `O_APPEND`.
    #[inline(always)]
    pub fn start(self, handle: &Handle) -> f64 {
        if self.is_position() {
            handle.position().get()
        } else {
            self.0
        }
    }
}
#[inline(always)]
fn write_stored(
    outside: &mut Outside,
    me: Caller,
    file: FileId,
    fd: i32,
    spot: Spot,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    let row = file.row();
    if step.is_later() || bytes > STAGE_BYTES {
        return Err(Refusal::NotHere.into());
    }
    if row.kind().is(FileKind::Device) {
        return Ok(write_device(row, bytes)?);
    }
    write_file(outside, me, fd, spot, bytes, step)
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
    spot: Spot,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    let ms = host::now(outside);
    let written = edit_hot(outside, me.worker, |edit| {
        let (handle, inode) = file_of(me, fd, step)?;
        let from = me.area().stage().part(0, bytes);
        write_from(edit, handle, inode, spot, from, ms)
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
pub fn file_of(me: Caller, fd: i32, step: Step) -> Result<(&'static Handle, InodeId), Refusal> {
    let row = opened(me, fd, step)?.row();
    let flags = row.flags().get();
    // Whoever watches files wants to hear of this. And nothing here waits for the disk.
    let is_usual = row.kind().is(FileKind::Regular)
        && flags.may_write()
        && !flags.saves()
        && head().watched().get() & told::WRITTEN == 0;
    if !is_usual {
        return Err(Refusal::NotHere);
    }
    let handle = row.handle().get().ok_or(Refusal::NotHere)?.row();
    let inode = handle.inode().get().ok_or(Refusal::NotHere)?;
    if inode.is_computed() || !inode.row().mode().get().is(FileType::File) {
        return Err(Refusal::NotHere);
    }
    Ok((handle, inode))
}
/// With `O_APPEND` at the end. The position moves in the same change.
#[inline(always)]
fn write_from(
    edit: Edit,
    handle: &Handle,
    inode: InodeId,
    spot: Spot,
    from: &Bytes,
    ms: f64,
) -> Result<u32, Halt> {
    let row = inode.row();
    // The disk Worker may find room when it looks again.
    if lacks_room(row.volume().get()) {
        return Err(Refusal::NotHere.into());
    }
    let size = row.size().get();
    let start = if handle.flags().get() & open_flag::APPEND != 0 {
        size
    } else {
        spot.start(handle)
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
    if spot.is_position() {
        edit.set_hot(handle.position(), end);
    }
    let size = if end > size { end } else { size };
    touch_file(edit, inode, size, Times::take(edit.quiet(), ms));
    Ok(count)
}
/// How many of `bytes` bytes a file has place for from `start` on.
#[inline(always)]
pub fn fitting(start: f64, bytes: u32) -> u32 {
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
pub fn clear_past_end(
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

// The size of a file

/// `ftruncate`. The answer is 1 when there is more to cut, and then the same call goes on with that.
#[unsafe(no_mangle)]
pub extern "C" fn truncate(caller: u32, fd: i32, size: i64, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    resize_open(&mut outside, me, fd, size, Step(how)).into()
}
#[inline(always)]
fn resize_open(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    size: i64,
    step: Step,
) -> Result<u32, Stop> {
    let ms = host::now(outside);
    let resized = edit(outside, me.worker, |edit| {
        // A step that goes on has its file already.
        if me.thread.uses().is(None) {
            me.file(fd)?;
        }
        let file = opened(me, fd, step)?;
        can_resize(file.row())?;
        let (_, inode) = file_of(me, fd, step)?;
        let left = resize(edit, inode, size_of_file(size)?, ms)?;
        keep(*edit, me, file, step);
        Ok(left)
    });
    match resized {
        Ok(is_more_left) => Ok(is_more_left as u32),
        Err(Halt::Refused(refusal)) => Err(refusal.into()),
        Err(Halt::Cold(page)) => Err(ask_for(outside, me, fd, step, page, 1)),
        Err(Halt::Torn) => Err(Refusal::NotHere.into()),
    }
}
/// Whether a program may change the size of what it has open.
#[inline(always)]
fn can_resize(row: &File) -> Result<(), Refusal> {
    let kind = row.kind();
    match Behind::of(kind.get()) {
        Behind::Store if kind.is(FileKind::Regular) && row.flags().get().may_write() => Ok(()),
        Behind::Store if !kind.is(FileKind::Computed) => Err(Errno::EINVAL.into()),
        Behind::Pipe(_) | Behind::Fifo | Behind::Terminal | Behind::Tty | Behind::Master => {
            Err(Errno::EINVAL.into())
        }
        Behind::Store
        | Behind::Event
        | Behind::Timer
        | Behind::Signals
        | Behind::Epoll
        | Behind::Elsewhere => Err(Refusal::NotHere),
    }
}
/// `truncate`, when one change is enough for it.
#[unsafe(no_mangle)]
pub extern "C" fn truncate_at(
    caller: u32,
    directory: i32,
    size: i64,
    bytes: u32,
    a: v128,
    b: v128,
    c: v128,
    d: v128,
) -> Answer {
    let given = Given::new(directory, true, bytes, Head64(a, b, c, d));
    with_paths(caller, |outside, me| {
        let ms = host::now(outside);
        edit(outside, me.worker, |edit| {
            unwatched()?;
            let question = given.by(edit.quiet(), me)?;
            let inode = find(edit.quiet(), question)?;
            let row = inode.row();
            let mode = row.mode().get();
            if mode.is(FileType::Dir) {
                return Err(Errno::EISDIR.into());
            }
            // Before its mode counts, as on Linux.
            if !mode.is(FileType::File) {
                return Err(Errno::EINVAL.into());
            }
            if !question.who.may(row, mode, may::WRITE) {
                return Err(Errno::EACCES.into());
            }
            let size = size_of_file(size)?;
            // By the next step the path could lead to another file. TypeScript keeps this one for all steps.
            if is_long(row.size().get() - size) {
                return Err(Refusal::NotHere);
            }
            let resized = resize(edit, inode, size, ms);
            resized.map(|_| ()).map_err(|halt| match halt {
                Halt::Refused(refusal) => refusal,
                Halt::Cold(_) | Halt::Torn => Refusal::NotHere,
            })
        })
    })
}
/// The size that a program asks for, if a file can have it.
#[inline(always)]
fn size_of_file(size: i64) -> Result<f64, Errno> {
    if size < 0 {
        return Err(Errno::EINVAL);
    }
    let size = size as f64;
    if size > LARGEST {
        return Err(Errno::EFBIG);
    }
    Ok(size)
}
/// Gives a file another size. Of a long one it only cuts off a part, which leaves it whole, and answers that there is more.
#[inline(always)]
fn resize(edit: Edit, inode: InodeId, size: f64, ms: f64) -> Result<bool, Halt> {
    let row = inode.row();
    // Its bytes are elsewhere, so somebody has to bring what stays.
    if !row.aux().is(0) {
        return Err(Refusal::NotHere.into());
    }
    let old = row.size().get();
    if size > old && lacks_room(row.volume().get()) {
        return Err(Refusal::NotHere.into());
    }
    edit.open(inode);
    let wanted = pages_of(size);
    let left = cut_pages(edit, inode, pages_of(old), wanted);
    if size > old {
        let cleared = clear_past_end(edit, inode, old, size, Spared::NONE)?;
        if let Some(page) = cleared {
            free_page(edit, page);
        }
    }
    let is_more_left = left > wanted;
    let size = if is_more_left {
        left as f64 * PAGE_BYTES as f64
    } else {
        size
    };
    touch_file(edit, inode, size, Times::take(edit.quiet(), ms));
    Ok(is_more_left)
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
