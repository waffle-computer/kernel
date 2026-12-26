//! `write`, and the writing of files. The bytes are on the Worker's stage, and go into the file as one change. So who reads
//! meanwhile sees all of them or none, and somebody who is cut short leaves the file as it was. Only when its pages push each other
//! out of memory there are several changes, see [`ends_before`]. A longer write is in `long_writes`, unless there are too few pages
//! for it.
use crate::asks::{self, source_of};
use crate::calls::{ANOTHER_BY_NOW, Behind, Caller, Given, begin, with_paths};
use crate::entries::free_pieces;
use crate::files::find_node;
use crate::held::{Step, keep, opened};
use crate::inodes::{Times, is_kept, lacks_room, no_room, touch_file};
use crate::loads::{ends_before, stop_of};
use crate::needs::Need;
use crate::notices::{tell_found, tell_open};
use crate::pages::{
    Extent, Halt, LARGEST, Spared, cut_pages, free_page, page_index, page_offset, page_to_write,
    pages_of, place_of,
};
use crate::rights::expect_open;
use crate::stat::Head64;
use crate::{events, pipes, proc, sockets, terminals};
use abi::layout::{Device, Errno, FileKind, FileType, Wants, may, open_flag, store, told};
use abi::{Answer, Numbered, Refusal, Reply, Stop, TO_SAVE};
use core::arch::wasm32::v128;
use ground::bytes::Bytes;
use ground::edit::{Edit, edit, edit_hot};
use ground::host;
use ground::ids::{EntryId, FileId, HandleId, InodeId, Node, PageId};
use ground::lock::Outside;
use ground::tables::area::STAGE_BYTES;
use ground::tables::files::File;
use ground::tables::processes::Process;
use ground::tables::store::{Handle, PAGE_BYTES, Place};
use ground::word::Named;

/// The first `bytes` of the stage go out, or as many as there is room for. More than the stage holds means that it is full, and
/// that the program has so many in all. They go to `place`, as `pwrite` wants it, or where the position of the open file is when
/// that is below 0. With `O_APPEND` it is always the end, as on Linux. [`TO_SAVE`] may be beside the count.
#[unsafe(no_mangle)]
pub extern "C" fn write(caller: u32, fd: i32, place: f64, bytes: u32, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    let (step, spot) = (Step(how), Spot(place));
    let file = match opened(me, fd, step) {
        Ok(file) => file,
        Err(refusal) => return Err::<u32, Refusal>(refusal).into(),
    };
    // Not a `match`: when it has many arms, the compiler takes each for rare, and what a change needs then goes over a stack.
    let kind = file.row().kind().get();
    if kind == Some(FileKind::Regular) && bytes <= STAGE_BYTES {
        return write_file(&mut outside, me, fd, spot, bytes, step).into();
    }
    // Its place counts for nothing: a program can only write the name of a process, and that is always the whole name.
    if kind == Some(FileKind::Computed) {
        return proc::write(caller, fd, bytes.min(STAGE_BYTES), step);
    }
    let is_terminal = kind == Some(FileKind::Tty) || kind == Some(FileKind::Master);
    if is_terminal && spot.is_position() {
        return terminals::write(caller, fd, bytes, step);
    }
    write_elsewhere(&mut outside, me, file, fd, spot, bytes, step).into()
}
/// Where a write goes. It stays one number until somebody needs to know: with an `Option` from the start, the compiler makes two
/// copies of all that follows, and what the change under the lock needs goes over a stack.
#[derive(Clone, Copy)]
pub struct Spot(pub f64);
/// Where the position of the open file is.
pub const AT_POSITION: Spot = Spot(-1.0);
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
/// What is no file of the store.
#[inline(always)]
fn write_elsewhere(
    outside: &mut Outside,
    me: Caller,
    file: FileId,
    fd: i32,
    spot: Spot,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    let row = file.row();
    let kind = row.kind().get();
    // All that the call has left goes at once. After a step of its own, the rest could go to what another thread puts here.
    if kind == Some(FileKind::Device) {
        return Ok(write_device(row, bytes)?);
    }
    if kind == Some(FileKind::Regular) {
        return Err(Refusal::NotHere.into());
    }
    if !spot.is_position() {
        return Err(without_places(row).into());
    }
    let staged = bytes.min(STAGE_BYTES);
    match Behind::of(kind) {
        Behind::Event => events::write(outside, me.number(), fd, staged, step).unpack(),
        // This one has to know all that is left: a datagram goes as a whole, and what nobody reads any more is lost at once.
        Behind::Socket => sockets::write(outside, me.number(), fd, bytes, step).unpack(),
        Behind::Timer | Behind::Signals | Behind::Epoll | Behind::Process => {
            Err(Errno::EINVAL.into())
        }
        _ => pipes::write(outside, me, fd, staged, step),
    }
}
/// A write of no bytes at all, which moves nothing. When that is a list without bytes, as `writev` may have it, it only asks whether
/// the file may be written.
#[unsafe(no_mangle)]
pub extern "C" fn write_nothing(
    caller: u32,
    fd: i32,
    place: f64,
    is_list: bool,
    how: u32,
) -> Reply {
    let (me, mut outside) = begin(caller);
    let step = Step(how);
    let row = match open_to_write(me, fd, Spot(place), step) {
        Ok(row) => row,
        Err(refusal) => return Err::<u32, Refusal>(refusal).into(),
    };
    if is_list {
        return Ok::<u32, Refusal>(0).into();
    }
    let kind = row.kind().get();
    match Behind::of(kind) {
        // The name of a process is empty then.
        Behind::Store if kind == Some(FileKind::Computed) => proc::write(caller, fd, 0, step),
        Behind::Store if kind == Some(FileKind::Device) => write_device(row, 0).into(),
        // It may have no other side any more, or this program may not print now.
        Behind::Tty => terminals::write(caller, fd, 0, step),
        Behind::Socket => sockets::write(&mut outside, caller, fd, 0, step)
            .unpack()
            .into(),
        Behind::Store | Behind::Pipe(_) | Behind::Fifo | Behind::Master => {
            Ok::<u32, Refusal>(0).into()
        }
        Behind::Event
        | Behind::Timer
        | Behind::Signals
        | Behind::Epoll
        | Behind::Watching
        | Behind::Process => Err::<u32, Refusal>(Errno::EINVAL.into()).into(),
        Behind::Terminal => Err::<u32, Refusal>(Refusal::NotHere).into(),
        Behind::Elsewhere => Err::<u32, Refusal>(ANOTHER_BY_NOW).into(),
    }
}
/// The open file, if a program may write there.
#[inline(always)]
fn open_to_write(me: Caller, fd: i32, spot: Spot, step: Step) -> Result<&'static File, Refusal> {
    let row = opened(me, fd, step)?.row();
    if !row.flags().get().may_write() {
        return Err(Errno::EBADF.into());
    }
    if !spot.is_position() {
        Behind::of(row.kind().get()).stored_or(Errno::ESPIPE)?;
    }
    Ok(row)
}
/// What `pwrite` hears of something that has no positions.
#[inline(always)]
fn without_places(row: &File) -> Refusal {
    if !row.flags().get().may_write() {
        return Errno::EBADF.into();
    }
    let is_stored = Behind::of(row.kind().get()).stored_or(Errno::ESPIPE);
    is_stored.err().unwrap_or(Refusal::NotHere)
}
/// Bytes for a device are gone.
#[inline(always)]
fn write_device(row: &File, bytes: u32) -> Result<u32, Refusal> {
    if !row.flags().get().may_write() {
        return Err(Errno::EBADF.into());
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
    let mut most = bytes;
    let halt = loop {
        let written = edit_hot(outside, me.worker, |edit| {
            let target = target_of(me, fd, step)?;
            let from = me.area().stage().part(0, most);
            let count = write_from(edit, me, target.handle, target.inode, spot, from, ms)?;
            Ok(count | target.to_save())
        });
        match written {
            Ok(count) => return Ok(count),
            Err(Halt::Cold(page)) => match begins_before(me, fd, spot, step, page) {
                Some(start) if up_to(page, start) < most => most = up_to(page, start),
                _ => break Halt::Cold(page),
            },
            Err(halt) => break halt,
        }
    };
    Err(stop_of(halt, outside, me, fd, step))
}
/// So many bytes there are from `start` to this page.
#[inline(always)]
fn up_to(page: u32, start: f64) -> u32 {
    (page as f64 * PAGE_BYTES as f64 - start) as u32
}
/// This page of a write is only on disk. Where the write begins, if the pages in front of it are to be written alone, as for reads: see
/// [`ends_before`]. The others come with the next step.
#[inline(always)]
pub fn begins_before(me: Caller, fd: i32, spot: Spot, step: Step, page: u32) -> Option<f64> {
    let Target { handle, inode, .. } = target_of(me, fd, step).ok()?;
    let start = start_of(handle.row(), inode, spot);
    ends_before(me, step, inode, page_index(start), page).then_some(start)
}
/// With `O_APPEND` it is the end of the file.
#[inline(always)]
pub fn start_of(handle: &Handle, inode: InodeId, spot: Spot) -> f64 {
    if is_appending(handle) {
        return inode.row().size().get();
    }
    spot.start(handle)
}
#[inline(always)]
pub fn is_appending(handle: &Handle) -> bool {
    handle.flags().get() & open_flag::APPEND != 0
}
/// A file of the store that a descriptor can write.
pub struct Target {
    file: &'static File,
    pub handle: HandleId,
    pub inode: InodeId,
}
impl Target {
    /// What goes beside the count of a write. A file that is only in memory has nothing to wait for.
    #[inline(always)]
    pub fn to_save(&self) -> u32 {
        let has_to = self.file.flags().get().saves() && is_kept(self.inode.row().volume().get());
        if has_to { TO_SAVE } else { 0 }
    }
}
#[inline(always)]
pub fn target_of(me: Caller, fd: i32, step: Step) -> Result<Target, Refusal> {
    let row = opened(me, fd, step)?.row();
    if !row.kind().is(FileKind::Regular) {
        return Err(Refusal::NotHere);
    }
    if !row.flags().get().may_write() {
        return Err(Errno::EBADF.into());
    }
    let handle = row.handle().get().ok_or(Refusal::NotHere)?;
    let Some(Node::Stored(inode)) = handle.row().node().get() else {
        return Err(Refusal::NotHere);
    };
    if !inode.row().mode().get().is(FileType::File) {
        return Err(Refusal::NotHere);
    }
    expect_open(me, inode)?;
    Ok(Target {
        file: row,
        handle,
        inode,
    })
}
/// With `O_APPEND` at the end. The position moves in the same change.
#[inline(always)]
fn write_from(
    edit: Edit,
    me: Caller,
    opened: HandleId,
    inode: InodeId,
    spot: Spot,
    from: &Bytes,
    ms: f64,
) -> Result<u32, Halt> {
    let (row, handle) = (inode.row(), opened.row());
    let volume = row.volume().get();
    if lacks_room(volume) {
        return Err(no_room(edit, volume, 0).into());
    }
    // The page has replaced the file since it was opened. What is written now would be lost once the new contents come.
    if !row.aux().is(0) {
        return Err(Errno::EIO.into());
    }
    let size = row.size().get();
    let start = start_of(handle, inode, spot);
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
    let times = Times::take(edit.quiet(), ms);
    touch_file(edit, inode, size, times, Some(me.process));
    tell_open(*edit, told::WRITTEN, inode, opened);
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
        is_size(size)?;
        if step.is_later() {
            return cut_on(edit, me, opened(me, fd, step)?, size_of_file(size)?, ms);
        }
        // A step that goes on has its file already.
        if me.thread.uses().is(None) {
            me.file(fd)?;
        }
        let file = opened(me, fd, step)?;
        can_resize(file.row())?;
        let size = size_of_file(size)?;
        // As on Linux, where it is allowed and changes nothing.
        if file.row().kind().is(FileKind::Computed) {
            return Ok(false);
        }
        let Target { handle, inode, .. } = target_of(me, fd, step)?;
        let is_more_left = resize(edit, me.process, inode, size, ms)?;
        keep(*edit, me, file, step);
        // Once for the whole call.
        if !is_more_left {
            tell_open(*edit, told::WRITTEN, inode, handle);
        }
        Ok(is_more_left)
    });
    match resized {
        Ok(is_more_left) => Ok(is_more_left as u32),
        Err(halt) => Err(stop_of(halt, outside, me, fd, step)),
    }
}
/// The next step of a call that was allowed to cut the file. Others may have changed it since. All of this call comes before that, so
/// it only takes more away, and it is over when there is nothing to take.
#[inline(always)]
fn cut_on(edit: Edit, me: Caller, file: FileId, size: f64, ms: f64) -> Result<bool, Halt> {
    let handle = file.row().handle().get().ok_or(Refusal::NotHere)?;
    let Some(Node::Stored(inode)) = handle.row().node().get() else {
        return Err(Refusal::NotHere.into());
    };
    let row = inode.row();
    let has_more = row.aux().is(0) && row.size().get() > size;
    let is_more_left = has_more && resize(edit, me.process, inode, size, ms)?;
    if !is_more_left {
        tell_open(*edit, told::WRITTEN, inode, handle);
    }
    Ok(is_more_left)
}
/// Whether a program may change the size of what it has open.
#[inline(always)]
fn can_resize(row: &File) -> Result<(), Refusal> {
    let kind = row.kind();
    Behind::of(kind.get()).stored_or(Errno::EINVAL)?;
    let has_size = kind.is(FileKind::Regular) || kind.is(FileKind::Computed);
    if has_size && row.flags().get().may_write() {
        Ok(())
    } else {
        Err(Errno::EINVAL.into())
    }
}
/// `truncate`. The answer is 1 when it takes several steps. Then it has changed nothing yet, because the path could lead to another
/// file by the next one, and the file has to be opened for the time of the call.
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
    // Whether there is such a file counts only after this.
    if size < 0 {
        return Refusal::from(Errno::EINVAL).into();
    }
    let given = Given::new(directory, true, bytes, Head64(a, b, c, d));
    with_paths(caller, |outside, me| {
        let ms = host::now(outside);
        edit(outside, me.worker, |edit| {
            is_size(size)?;
            let question = given.by(edit.quiet(), me)?;
            let inode = match find_node(edit.quiet(), question)? {
                Node::Stored(inode) => inode,
                // It leads to a pipe, or to something else without a size.
                Node::Computed(link) if proc::is_link(link) => return Err(Errno::EINVAL.into()),
                Node::Computed(file) => {
                    proc::may_open(edit.quiet(), question.who.uid, file, open_flag::WRITE)?;
                    size_of_file(size)?;
                    return Ok(false);
                }
            };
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
            // Before the file is opened for a call of several steps, because that has no path to wait with.
            if size > 0.0 && !row.aux().is(0) {
                let found = asks::contents(me.area(), inode, Wants::ToChange);
                return Err(found.unpack().err().unwrap_or(Refusal::NotHere));
            }
            if is_long(row.size().get() - size) {
                return Ok(true);
            }
            resize(edit, me.process, inode, size, ms).map_err(|halt| match halt {
                Halt::Refused(refusal) => refusal,
                Halt::Cold(page) => Need::Page(inode, page).note(me.area()),
                // Nobody changes a file while this has the lock.
                Halt::Torn => Refusal::NotHere,
            })?;
            tell_found(*edit, told::WRITTEN, inode, question);
            Ok(false)
        })
    })
}
/// No file has such a size, whatever a call says of the file. Linux tells that first.
#[inline(always)]
fn is_size(size: i64) -> Result<(), Errno> {
    if size < 0 { Err(Errno::EINVAL) } else { Ok(()) }
}
/// The size that a program asks for, if a file can be so long.
#[inline(always)]
fn size_of_file(size: i64) -> Result<f64, Errno> {
    let size = size as f64;
    if size > LARGEST {
        return Err(Errno::EFBIG);
    }
    Ok(size)
}
/// Gives a file another size. Of a long one it only cuts off a part, which leaves it whole, and answers that there is more. Contents that are
/// elsewhere have to be there before that, unless none of them stay. Only a file that was replaced while somebody had it open comes here
/// without them.
#[inline(always)]
fn resize(edit: Edit, by: &Process, inode: InodeId, size: f64, ms: f64) -> Result<bool, Halt> {
    let row = inode.row();
    if size == 0.0 {
        return Ok(empty(edit, inode, ms, Some(by)) > 0);
    }
    if !row.aux().is(0) {
        return Err(Errno::EIO.into());
    }
    let old = row.size().get();
    let volume = row.volume().get();
    if size > old && lacks_room(volume) {
        return Err(no_room(edit, volume, 0).into());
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
    touch_file(edit, inode, size, Times::take(edit.quiet(), ms), Some(by));
    Ok(is_more_left)
}
/// Whether one change could not free all pages of a file with so many bytes.
#[inline(always)]
pub fn is_long(size: f64) -> bool {
    size > (store::STEP_PAGES * store::PAGE_BYTES) as f64
}
/// Takes a file's bytes away, or of a long one as many as one change can. Answers how many pages are left. Contents that are elsewhere are
/// gone with the first step: what is left of the file is as good as any other then.
#[inline(always)]
pub fn empty(edit: Edit, inode: InodeId, ms: f64, by: Option<&Process>) -> u32 {
    edit.open(inode);
    if source_of(inode).is_some() {
        forget_source(edit, inode);
    }
    clear_pages(edit, inode, ms, by)
}
/// Discard old pages while keeping the source installed by an image update.
#[inline(always)]
pub fn clear_pages(edit: Edit, inode: InodeId, ms: f64, by: Option<&Process>) -> u32 {
    let left = cut_pages(edit, inode, pages_of(inode.row().size().get()), 0);
    let size = left as f64 * PAGE_BYTES as f64;
    touch_file(edit, inode, size, Times::take(edit.quiet(), ms), by);
    left
}
/// Nothing stands for its contents any more.
#[inline(never)]
pub fn forget_source(edit: Edit, inode: InodeId) {
    let row = inode.row();
    free_pieces(
        edit,
        row.volume().get(),
        EntryId::from_word(row.aux().get()),
    );
    edit.set(row.aux(), 0);
}
