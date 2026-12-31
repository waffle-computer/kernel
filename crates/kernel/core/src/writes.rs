//! `write`, and the writing of files. The bytes are on the Worker's stage, and go into the file as one change. So who reads
//! meanwhile sees all of them or none, and somebody who is cut short leaves the file as it was. A longer write is in `long_writes`.
use crate::asks::source_of;
use crate::calls::{ANOTHER_BY_NOW, Behind, Caller, begin, bytes_at, changed, handle_of, kind_of};
use crate::entries::free_pieces;
use crate::held::{Step, hold, keep, opened};
use crate::inodes::{Times, is_kept, lacks_room, no_room, touch_file};
use crate::loads::{ends_before, stop_of};
use crate::mappings::access::{self, Source};
use crate::needs::Need;
use crate::notices::tell_open;
use crate::pages::{
    Extent, Halt, LARGEST, MAPS_OF_A_STEP, Spared, cut_pages, give_back, page_index, page_offset,
    page_to_write, pages_of, place_of, small_step,
};
use crate::renewals;
use crate::rights::expect_open;
use crate::room::with_room;
use crate::{events, pipes, proc, sockets, terminals};
use abi::layout::{Device, Errno, FileKind, open_flag, told};
use abi::{IS_FILE, Numbered, Refusal, Reply, Stop, TO_SAVE};
use ground::bytes::Bytes;
use ground::edit::Edit;
use ground::host;
use ground::ids::{EntryId, FileId, HandleId, InodeId, Owner, PageId};
use ground::lock::{self, Ending, Outside, Quiet};
use ground::packed::Packed;
use ground::tables::area::STAGE_BYTES;
use ground::tables::files::File;
use ground::tables::processes::Process;
use ground::tables::store::{Handle, PAGE_BYTES, Place, head, page_count};
use ground::word::Named;

/// The first `bytes` of the stage go out, or as many as there is room for. More than the stage holds means that it is full, and
/// that the program has so many in all. They go to `place`, as `pwrite` wants it, or where the position of the open file is when
/// that is below 0. With `O_APPEND` it is always the end, as on Linux. [`TO_SAVE`] may be beside the count, and [`IS_FILE`] beside
/// `NotHere`: the bytes for a file go into it as one change, so what doesn't fit onto the stage begins with `take_pages`.
#[unsafe(no_mangle)]
pub extern "C" fn write(caller: u32, fd: i32, place: f64, bytes: u32, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    access::begin_step(me.area());
    let (step, spot) = (Step(how), Spot(place));
    let is_alone = me.is_alone();
    let file = match opened(me, fd, step) {
        Ok(file) => file,
        Err(refusal) => return Err::<u32, Refusal>(refusal).into(),
    };
    // Not a `match`: when it has many arms, the compiler takes each for rare, and what a change needs then goes over a stack.
    let kind = file.row().kind().get();
    if kind == Some(FileKind::Regular) && bytes <= STAGE_BYTES {
        return write_file(&mut outside, me, fd, spot, bytes, step);
    }
    let own = is_alone.then_some(file);
    if kind == Some(FileKind::Device) {
        return write_device(&mut outside, me, own, fd, bytes, step).into();
    }
    // Its place counts for nothing: a program can only write the name of a process, and that is always the whole name.
    if kind == Some(FileKind::Computed) {
        return proc::write(caller, fd, bytes.min(STAGE_BYTES), step);
    }
    let is_terminal = kind == Some(FileKind::Tty) || kind == Some(FileKind::Master);
    if is_terminal && spot.is_position() {
        return terminals::write(caller, fd, bytes, step);
    }
    if kind == Some(FileKind::Regular) {
        return Reply::with(Refusal::NotHere.into(), IS_FILE);
    }
    let look = Look { kind, own };
    write_elsewhere(&mut outside, me, look, fd, spot, bytes, step).into()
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
/// What `write` found at its descriptor without the lock.
#[derive(Clone, Copy)]
struct Look {
    kind: Option<FileKind>,
    /// No other thread was there before the look, so this file stays there for the whole call.
    own: Option<FileId>,
}
/// What is no file of the store.
#[inline(always)]
fn write_elsewhere(
    outside: &mut Outside,
    me: Caller,
    look: Look,
    fd: i32,
    spot: Spot,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    let kind = look.kind;
    if !spot.is_position() || is_never_written(kind) {
        expect_still(outside, me.number(), look, fd, spot, step).unpack()?;
        return Err(ANOTHER_BY_NOW.into());
    }
    let staged = bytes.min(STAGE_BYTES);
    match Behind::of(kind) {
        Behind::Event => events::write(outside, me.number(), fd, staged, step).unpack(),
        // This one has to know all that is left: a datagram goes as a whole, and what nobody reads any more is lost at once.
        Behind::Socket => sockets::write(outside, me.number(), fd, bytes, step).unpack(),
        Behind::Timer | Behind::Signals | Behind::Epoll | Behind::Process => {
            expect_still(outside, me.number(), look, fd, spot, step).unpack()?;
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
    let Look { kind, own } = match open_to_write(&mut outside, me, fd, Spot(place), step) {
        Ok(look) => look,
        Err(refusal) => return Err::<u32, Refusal>(refusal).into(),
    };
    if is_list || kind == Some(FileKind::Regular) {
        return Ok::<u32, Refusal>(0).into();
    }
    match Behind::of(kind) {
        // The name of a process is empty then.
        Behind::Store if kind == Some(FileKind::Computed) => proc::write(caller, fd, 0, step),
        Behind::Store if kind == Some(FileKind::Device) => {
            write_device(&mut outside, me, own, fd, 0, step).into()
        }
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
        Behind::Folder => Err::<u32, Refusal>(Refusal::Outside).into(),
        Behind::Terminal => Err::<u32, Refusal>(Refusal::NotHere).into(),
        Behind::Elsewhere => Err::<u32, Refusal>(ANOTHER_BY_NOW).into(),
    }
}
/// What kind of file is open there, if a program may write it.
///
/// Another thread may close the file at any moment, and then its row is somebody else's. So only a program without one looks without the
/// lock. The call has asked for that before its first look, see [`Caller::is_alone`].
#[inline(always)]
fn open_to_write(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    spot: Spot,
    step: Step,
) -> Result<Look, Refusal> {
    if me.is_alone() {
        let file = opened(me, fd, step)?;
        match kind_to_write(None, file, spot) {
            Err(ANOTHER_BY_NOW) => {}
            Err(refusal) => return Err(refusal),
            Ok(kind) => {
                return Ok(Look {
                    kind: Some(kind),
                    own: Some(file),
                });
            }
        }
    }
    let kind = kind_to_write_locked(outside, me.number(), fd, spot, step).unpack()?;
    Ok(Look {
        kind: Some(kind),
        own: None,
    })
}
#[inline(never)]
fn kind_to_write_locked(
    outside: &mut Outside,
    caller: u32,
    fd: i32,
    spot: Spot,
    step: Step,
) -> Packed<Result<FileKind, Refusal>> {
    let me = Caller::of(caller);
    Packed::new(lock::with(outside, me.worker, |locked| {
        kind_to_write(Some(locked.quiet()), opened(me, fd, step)?, spot)
    }))
}
#[inline(always)]
fn kind_to_write(quiet: Option<Quiet>, file: FileId, spot: Spot) -> Result<FileKind, Refusal> {
    let row = file.row();
    let kind = kind_of(quiet, row)?;
    if !row.flags().get().may_write() {
        // Neither an anonymous pipe nor a named FIFO has positions, even at the end that cannot write.
        if !spot.is_position() && matches!(kind, FileKind::PipeRead | FileKind::Fifo) {
            return Err(Errno::ESPIPE.into());
        }
        return Err(Errno::EBADF.into());
    }
    if is_never_written(Some(kind)) {
        return Err(match quiet {
            Some(_) => row.broken(ground::Place::InvalidOpenFileKind),
            None => ANOTHER_BY_NOW,
        });
    }
    if !spot.is_position() {
        Behind::of(Some(kind)).stored_or(quiet, row, Errno::ESPIPE)?;
    }
    Ok(kind)
}
/// No open gives a program one of these to write to.
#[inline(always)]
fn is_never_written(kind: Option<FileKind>) -> bool {
    matches!(kind, Some(FileKind::Directory | FileKind::Image))
}
/// Before `write` refuses what it found, a look as that of [`open_to_write`]. It has a refusal of its own for what may not be
/// written, or has no places for `pwrite`. When something of another kind is there by now, the call begins anew.
#[inline(never)]
fn expect_still(
    outside: &mut Outside,
    caller: u32,
    look: Look,
    fd: i32,
    spot: Spot,
    step: Step,
) -> Packed<Result<(), Refusal>> {
    let now = match look.own.map(|file| kind_to_write(None, file, spot)) {
        None | Some(Err(ANOTHER_BY_NOW)) => {
            kind_to_write_locked(outside, caller, fd, spot, step).unpack()
        }
        Some(now) => now,
    };
    Packed::new(match now {
        Ok(kind) if Some(kind) == look.kind => Ok(()),
        Ok(_) => Err(ANOTHER_BY_NOW),
        Err(refusal) => Err(refusal),
    })
}
/// Bytes for a device are gone. With other threads we look again under the lock: those for a file that another thread put there would
/// be lost.
#[inline(always)]
fn write_device(
    outside: &mut Outside,
    me: Caller,
    own: Option<FileId>,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Result<u32, Refusal> {
    if let Some(file) = own {
        return drop_bytes(file.row(), bytes);
    }
    drop_bytes_locked(outside, me.number(), fd, bytes, step).unpack()
}
#[inline(never)]
fn drop_bytes_locked(
    outside: &mut Outside,
    caller: u32,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Packed<Result<u32, Refusal>> {
    let me = Caller::of(caller);
    Packed::new(lock::with(outside, me.worker, |locked| {
        let row = opened(me, fd, step)?.row();
        if !row.kind().is(FileKind::Device) {
            return Err(changed(locked.quiet(), row));
        }
        drop_bytes(row, bytes)
    }))
}
#[inline(always)]
fn drop_bytes(row: &File, bytes: u32) -> Result<u32, Refusal> {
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
) -> Reply {
    let ms = host::now(outside);
    let written = with_room::<true, _, _>(outside, me.worker, |edit| {
        let target = target_of(Some(edit.quiet()), me, fd, step)?;
        let from = me.area().stage().part(0, bytes);
        let count = write_from(edit, me, target.handle, target.inode, spot, from, ms)?;
        // One comparison, because every short write makes it. A count never has the bit of a part.
        if count != bytes | step.part_bit() {
            keep_for_rest(edit, me.number(), fd, step);
        }
        Ok(count | target.to_save())
    });
    let halt = match written {
        Ok(count) => return Ok::<u32, Stop>(count).into(),
        // The page puts a file in place of another one with a single write, and what was there has to stay when that fails.
        Err(Stopped::Room(_)) if me.worker == Owner::PAGE => Errno::ENOSPC.into(),
        // The prefix needs no more pages than the first attempt found.
        Err(Stopped::Room(fewer)) => {
            access::once_more(me.area());
            return write(me.number(), fd, spot.0, fewer, step.of_a_part().0);
        }
        Err(Stopped::Halt(halt)) => halt,
    };
    Err::<u32, Stop>(wait_to_write(halt, outside, me, fd, spot, step)).into()
}
/// The write has more steps, and all of them are for the file of this one. Not inlined: with this in it, a short write that is done at
/// once takes longer.
#[cold]
#[inline(never)]
fn keep_for_rest(edit: Edit, caller: u32, fd: i32, step: Step) {
    let me = Caller::of(caller);
    // This edit has found it already.
    if let Ok(file) = opened(me, fd, step) {
        hold(*edit, me, file);
    }
}
/// A read can return the prefix it has seen. A writer must keep both ends of a
/// partial overwrite together, or another writer can get between them.
#[inline(always)]
pub fn wait_to_write(
    halt: Halt,
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    spot: Spot,
    step: Step,
) -> Stop {
    if let Halt::Cold(page) = halt
        && let Ok(target) = target_of(None, me, fd, step)
    {
        let inode = target.inode;
        let start = start_of(target.handle.row(), inode, spot);
        let first = page_index(start);
        if ends_before(me, step, inode, first, page) {
            let need = need_both_ends(inode, first, page);
            return stop_of(need.note(me.area()).into(), outside, me, fd, step);
        }
    }
    stop_of(halt, outside, me, fd, step)
}
/// The two ends have already displaced each other. A memory volume can bring
/// a short step in one load. Separate loads need room above the cache's eviction
/// threshold for the first page and its maps before asking for the next.
#[inline(always)]
fn need_both_ends(inode: InodeId, first: u32, last: u32) -> Need {
    let count = last - first + 1;
    if !is_kept(inode.row().volume().get()) && count <= small_step() {
        return Need::Together(inode, first, count);
    }
    let room = (page_count() >> 2) + MAPS_OF_A_STEP + 1;
    if head().pages_left().get() < room as i32 {
        return Need::Room(room);
    }
    Need::Page(inode, last)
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
/// Why the change of a write has been taken back.
#[derive(Clone, Copy)]
pub enum Stopped {
    Halt(Halt),
    /// There is room for so many bytes only, and no disk can help. They are written, as on Linux.
    Room(u32),
}
impl From<Halt> for Stopped {
    #[inline(always)]
    fn from(halt: Halt) -> Stopped {
        Stopped::Halt(halt)
    }
}
impl From<Refusal> for Stopped {
    #[inline(always)]
    fn from(refusal: Refusal) -> Stopped {
        Stopped::Halt(refusal.into())
    }
}
impl From<Errno> for Stopped {
    #[inline(always)]
    fn from(errno: Errno) -> Stopped {
        Stopped::Halt(errno.into())
    }
}
impl Ending for Stopped {
    #[inline(always)]
    fn takes_back(self) -> bool {
        true
    }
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
pub fn target_of(quiet: Option<Quiet>, me: Caller, fd: i32, step: Step) -> Result<Target, Refusal> {
    let row = opened(me, fd, step)?.row();
    if !row.kind().is(FileKind::Regular) {
        return Err(quiet.map_or(ANOTHER_BY_NOW, |quiet| changed(quiet, row)));
    }
    if !row.flags().get().may_write() {
        return Err(Errno::EBADF.into());
    }
    let handle = handle_of(quiet, row)?;
    let inode = bytes_at(quiet, handle)?;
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
) -> Result<u32, Stopped> {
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
    crate::memory_files::seals::allow_write(edit.quiet(), inode, start + from.len() as f64)?;
    let count = fitting(start, from.len());
    if count == 0 {
        return Err(Errno::EFBIG.into());
    }
    let route = access::write(edit, me, inode, start, count)?;
    let spared = Spared::by(edit, from.len().div_ceil(PAGE_BYTES));
    edit.open(inode);
    let cleared = if start > size {
        clear_past_end(edit, inode, size, start, spared)?
    } else {
        None
    };
    let (count, replaced) = match route {
        Source::Pages(count) => {
            let replaced = copy_in(edit, inode, from.part(0, count), start, size, spared)?;
            (count, replaced)
        }
        Source::Home(count) => (count, Replaced::NONE),
    };
    replaced.before(cleared).end(edit);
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
/// the page on which the file ended. A short write has them at hand, which is faster than the lists of `held_pages::Unused`.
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
    /// The last one given back is the first one taken. Like this, pages that lay in a row do so again.
    #[inline(always)]
    fn end(self, edit: Edit) {
        let Replaced([last, second, third, first]) = self;
        let end = |page: Option<PageId>| {
            if let Some(page) = page {
                give_back(edit, page);
            }
        };
        end(last);
        end(second);
        end(third);
        end(first);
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
) -> Result<Replaced, Stopped> {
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
        let page = match page_to_write(edit, inode, index, extent, spared).unpack() {
            Ok(page) => page,
            Err(Halt::Refused(Refusal::Errno(Errno::ENOSPC))) if done > 0 => {
                return Err(Stopped::Room(done));
            }
            Err(halt) => return Err(halt.into()),
        };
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
/// Fills page `index` of a file up to the end of the file, as a write within that page does.
#[inline(always)]
pub fn write_page(edit: Edit, inode: InodeId, index: u32, from: &Bytes) -> Result<(), Halt> {
    let start = f64::from(index) * f64::from(PAGE_BYTES);
    let size = inode.row().size().get();
    match copy_in(edit, inode, from, start, size, Spared::by(edit, 1)) {
        Ok(replaced) => {
            replaced.end(edit);
            Ok(())
        }
        Err(Stopped::Halt(halt)) => Err(halt),
        // Only a write of several pages can be short of room after a part of it.
        Err(Stopped::Room(_)) => ground::trap(),
    }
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
/// `size` without writing right behind it clears the rest of its last page first, up to `until`. If a part covers that place,
/// what a write has goes into the home later, and nothing covers the page until then. So all the rest of it is cleared. Answers
/// the page that a new one has replaced.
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
    if offset == 0 {
        return Ok(None);
    }
    let old = place_of(inode.row(), index);
    if old == Place::Hole {
        return Ok(None);
    }
    let page = page_to_write(edit, inode, index, EXTENT, spared).unpack()?;
    let rest = PAGE_BYTES - offset;
    let is_mapped = access::mapped(edit.quiet(), inode, size as u64)?;
    let count = if is_mapped {
        rest
    } else {
        rest.min((until - size) as u32)
    };
    page.bytes().part(offset, count).clear();
    Ok(replaced_by(page, old))
}

// The size of a file

/// `ftruncate`. The answer is 1 when there is more to cut, and then the same call goes on with that.
#[unsafe(no_mangle)]
pub extern "C" fn truncate(caller: u32, fd: i32, size: i64, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    access::begin_step(me.area());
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
    let resized = with_room::<false, _, _>(outside, me.worker, |edit| {
        is_size(size)?;
        if step.is_later() {
            return cut_on(edit, me, opened(me, fd, step)?, size_of_file(size)?, ms);
        }
        let file = opened(me, fd, step)?;
        can_resize(edit.quiet(), file.row())?;
        let size = size_of_file(size)?;
        // As on Linux, where it is allowed and changes nothing.
        if file.row().kind().is(FileKind::Computed) {
            return Ok(false);
        }
        let Target { handle, inode, .. } = target_of(Some(edit.quiet()), me, fd, step)?;
        let is_more_left = access::resize(edit, me.number(), inode, size, ms).unpack()?;
        keep(*edit, me, file, step);
        // Once for the whole call.
        if !is_more_left {
            tell_open(*edit, told::WRITTEN, inode, handle);
        }
        Ok(is_more_left)
    });
    if step.is_later() {
        access::goes_on(me.area());
    }
    match resized {
        Ok(is_more_left) => Ok(is_more_left as u32),
        Err(halt) => Err(stop_of(halt, outside, me, fd, step)),
    }
}
/// The next step of a call that was allowed to cut the file. Others may have changed it since. All of this call comes before that, so
/// it only takes more away, and it is over when there is nothing to take.
///
/// The descriptor still leads to the file of the first step, unless another thread has changed that: between two steps the caller lets
/// others run and waits for the lock, and neither runs a signal handler of its own. `kept-file.ts` fails when one does.
#[inline(always)]
fn cut_on(edit: Edit, me: Caller, file: FileId, size: f64, ms: f64) -> Result<bool, Halt> {
    let quiet = edit.quiet();
    let handle = file.row().open_handle(quiet);
    let inode = bytes_at(Some(quiet), handle)?;
    let row = inode.row();
    let has_more = row.aux().is(0) && row.size().get() >= size;
    let is_more_left = has_more && access::resize(edit, me.number(), inode, size, ms).unpack()?;
    if !is_more_left {
        tell_open(*edit, told::WRITTEN, inode, handle);
    }
    Ok(is_more_left)
}
/// Whether a program may change the size of what it has open. A call that has waited asks this of the file that it keeps, and another
/// thread may have put that there just before the wait.
#[inline(always)]
fn can_resize(quiet: Quiet, row: &File) -> Result<(), Refusal> {
    if row.flags().get().is_path_only() {
        return Err(Errno::EBADF.into());
    }
    let kind = row.kind();
    Behind::of(kind.get()).stored_or(Some(quiet), row, Errno::EINVAL)?;
    let has_size = kind.is(FileKind::Regular) || kind.is(FileKind::Computed);
    if has_size && row.flags().get().may_write() {
        Ok(())
    } else {
        Err(Errno::EINVAL.into())
    }
}
/// No file has such a size, whatever a call says of the file. Linux tells that first.
#[inline(always)]
pub fn is_size(size: i64) -> Result<(), Errno> {
    if size < 0 { Err(Errno::EINVAL) } else { Ok(()) }
}
/// The size that a program asks for, if a file can be so long.
#[inline(always)]
pub fn size_of_file(size: i64) -> Result<f64, Errno> {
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
pub fn resize(edit: Edit, by: &Process, inode: InodeId, size: f64, ms: f64) -> Result<bool, Halt> {
    let row = inode.row();
    crate::memory_files::seals::allow_size(edit.quiet(), inode, size)?;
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
            give_back(edit, page);
        }
    }
    // A longer length is public now, and others may append. Another cut would take that away. Pages that an allocation has reserved
    // behind it have only zeros, and stay charged until a truncate or the last release.
    let is_more_left = left > wanted && size <= old;
    let size = if is_more_left && size < old {
        old.min(left as f64 * PAGE_BYTES as f64)
    } else {
        size
    };
    touch_file(edit, inode, size, Times::take(edit.quiet(), ms), Some(by));
    Ok(is_more_left)
}
/// The same with all steps of whoever may not wait between two of them. That is the page. It would have to say that the file is cut only
/// in part when somebody else has the lock before the next one. So nobody gets the lock before the file is as long as it should be. A
/// step takes some microseconds.
#[inline(always)]
pub fn resize_far(
    edit: Edit,
    by: &Process,
    inode: InodeId,
    size: f64,
    ms: f64,
) -> Result<bool, Halt> {
    loop {
        let is_more_left = resize(edit, by, inode, size, ms)?;
        if !is_more_left || edit.worker() != Owner::PAGE {
            return Ok(is_more_left);
        }
        edit.savepoint();
    }
}
/// Takes a file's bytes away, or of a long one as many as one change can. Answers how many pages are left. Contents that are elsewhere are
/// gone with the first step: what is left of the file is as good as any other then.
#[inline(always)]
pub fn empty(edit: Edit, inode: InodeId, ms: f64, by: Option<&Process>) -> u32 {
    renewals::finish(edit, inode);
    edit.open(inode);
    if source_of(inode).is_some() {
        forget_source(edit, inode);
    }
    let old = inode.row().size().get();
    let left = cut_pages(edit, inode, pages_of(old), 0);
    let size = old.min(left as f64 * PAGE_BYTES as f64);
    touch_file(edit, inode, size, Times::take(edit.quiet(), ms), by);
    left
}
/// Takes all of them away in this hold of the lock, for the page, as [`resize_far`].
#[inline(never)]
pub fn empty_far(edit: Edit, inode: InodeId, ms: f64, by: Option<&Process>) {
    while empty(edit, inode, ms, by) > 0 {
        edit.savepoint();
    }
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
