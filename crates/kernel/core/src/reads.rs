//! `read`, and the reading of files. A reader takes no lock: it looks at the file's sequence word, copies to
//! the stage, and looks again. So what comes to the program is of this file, and one step shows one state of it. A file that
//! somebody changes all the time may be another one after each look, so after some of them a reader takes the lock. A long read
//! has several steps, and another process may write between two of them, as on Linux, which copies page by page.
//!
//! The position moves with the first step, over all that the read wants, as if it were over then. So nobody else's read gets a part
//! of it, and the later steps are reads at a place. When they bring less, because somebody has cut the file, the position goes back.
//! One that another process has too moves under the lock, together with the copy.
//!
//! For a page that is only on disk a read waits. When its pages push each other out of memory, a step ends before the next such page,
//! see [`ends_before`]. Programs in the system image are read in place, see [`read_in_image`].
use crate::calls::{ANOTHER_BY_NOW, Behind, Caller, begin, changed, kind_of};
use crate::disk::MOST_EXPECTED;
use crate::held::{Step, hold, keep, opened};
use crate::inodes::has_disk_worker;
use crate::loads::{ask_for, came_before, ends_before, is_lost, stop_of};
use crate::mappings::access::{self, Source};
use crate::needs::Need;
use crate::notices::{is_heard, tell_open};
use crate::pages::{page_index, page_offset, pages_of, place_of};
use crate::writes::{AT_POSITION, Spot};
use crate::{events, notices, pipes, proc, signal_files, sockets, terminals, timers};
use abi::layout::{Device, Errno, FileKind, FileType, mode_flag, moved, told};
use abi::{Answer, LongAnswer, Refusal, Reply, Stop};
use ground::bytes::Bytes;
use ground::host;
use ground::ids::{FileId, HandleId, InodeId, Node, Owner, PageId, ProgramId};
use ground::lock::{self, Locked, Outside, Quiet};
use ground::packed::Packed;
use ground::tables::area::STAGE_BYTES;
use ground::tables::store::{Inode, PAGE_BYTES, Place, head, page_count};
use ground::word::{Named, Word};

/// Only a read can see a torn copy or find that its position moved.
type Halt = crate::pages::Halt<()>;

/// So often a read looks at a file that somebody else is changing. Then it takes the lock, which that one needs too.
const TRIES: u32 = 64;
/// See `rest`. No call has so many bytes left.
pub const NO_FILE: u32 = u32::MAX;

/// Up to `bytes` onto the stage, and how many. `bytes` is all that the call still wants, which may be more than one step brings.
#[unsafe(no_mangle)]
pub extern "C" fn read(caller: u32, fd: i32, bytes: u32, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    access::begin_step(me.area());
    let step = Step(how);
    let is_alone = me.is_alone();
    let file = match opened(me, fd, step) {
        Ok(file) => file,
        Err(refusal) => return Err::<u32, Refusal>(refusal).into(),
    };
    let look = Look { file, is_alone };
    // `read_file` says something else when it has taken more than its first step brings.
    if bytes > STAGE_BYTES {
        me.area().rest().put(NO_FILE);
    }
    // Not a `match`, for the same reason as in `write`.
    let kind = file.row().kind().get();
    if kind == Some(FileKind::Regular) || kind == Some(FileKind::Device) {
        return read_stored(&mut outside, me, look, fd, bytes, step).into();
    }
    if kind == Some(FileKind::Computed) {
        return proc::read(caller, fd, proc::AT_POSITION, bytes, step);
    }
    if kind == Some(FileKind::Tty) || kind == Some(FileKind::Master) {
        return terminals::read(caller, fd, bytes, step);
    }
    if kind == Some(FileKind::Directory) {
        return read_directory(&mut outside, me, look, fd, step).into();
    }
    if kind == Some(FileKind::Image) {
        return read_in_image(&mut outside, caller, fd, AT_POSITION, bytes, step);
    }
    read_elsewhere(&mut outside, me, look, kind, fd, bytes, step).into()
}
/// What is no file with a name, but for a FIFO.
#[inline(always)]
fn read_elsewhere(
    outside: &mut Outside,
    me: Caller,
    look: Look,
    kind: Option<FileKind>,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    match Behind::of(kind) {
        Behind::Event => events::read(outside, me.number(), fd, bytes, step).unpack(),
        Behind::Timer => timers::read(outside, me.number(), fd, bytes, step).unpack(),
        Behind::Signals => signal_files::read(outside, me.number(), fd, bytes, step).unpack(),
        Behind::Socket => sockets::read(outside, me.number(), fd, bytes, step, 0).unpack(),
        Behind::Watching => notices::read(outside, me.number(), fd, bytes, step).unpack(),
        Behind::Epoll | Behind::Process => look.refuse(outside, me, fd, step, Errno::EINVAL),
        _ => pipes::read(outside, me, fd, bytes, step),
    }
}
/// A read for no bytes at all. When that is a list without bytes, as `readv` may have it, it only asks whether the file may be read.
/// `read` hears of a directory too. A descriptor of `inotify` refuses it when it has something to tell, and waits as long as it has
/// nothing.
#[unsafe(no_mangle)]
pub extern "C" fn read_nothing(caller: u32, fd: i32, is_list: bool, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    ask_to_read(&mut outside, me, fd, is_list, Step(how)).into()
}
#[inline(always)]
fn ask_to_read(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    is_list: bool,
    step: Step,
) -> Result<u32, Stop> {
    // As `open_to_write`: when another thread may close the file, a look without the lock can be at somebody else's.
    let kind = if me.is_alone() {
        kind_to_read(None, me, fd, step)
    } else {
        Err(ANOTHER_BY_NOW)
    };
    let kind = match kind {
        Err(ANOTHER_BY_NOW) => kind_to_read_locked(outside, me.number(), fd, step).unpack()?,
        told => told?,
    };
    match kind {
        _ if is_list => Ok(0),
        FileKind::Inotify => notices::read(outside, me.number(), fd, 0, step).unpack(),
        FileKind::Directory => Err(Errno::EISDIR.into()),
        FileKind::Event | FileKind::Timer | FileKind::Epoll | FileKind::Process => {
            Err(Errno::EINVAL.into())
        }
        // It can be a directory.
        FileKind::Folder => Err(Refusal::Outside.into()),
        _ => Ok(0),
    }
}
#[inline(never)]
fn kind_to_read_locked(
    outside: &mut Outside,
    caller: u32,
    fd: i32,
    step: Step,
) -> Packed<Result<FileKind, Refusal>> {
    let me = Caller::of(caller);
    Packed::new(lock::with(outside, me.worker, |locked| {
        kind_to_read(Some(locked.quiet()), me, fd, step)
    }))
}
/// What kind of file is open there, if a program may read it.
#[inline(always)]
fn kind_to_read(
    quiet: Option<Quiet>,
    me: Caller,
    fd: i32,
    step: Step,
) -> Result<FileKind, Refusal> {
    let file = opened(me, fd, step)?;
    if !may_read(file) {
        return Err(Errno::EBADF.into());
    }
    kind_of(quiet, file.row())
}
/// What a call found at its descriptor without the lock.
#[derive(Clone, Copy)]
struct Look {
    file: FileId,
    /// No other thread was there before the look, so the row stays that of this file for the whole call. Otherwise one may close it at any
    /// moment, and then the row is somebody else's: not even whether it may be read is sure.
    is_alone: bool,
}
impl Look {
    /// The file, when what is in its row counts.
    #[inline(always)]
    fn own(self) -> Option<FileId> {
        self.is_alone.then_some(self.file)
    }
    /// The look says `errno`. When that may be about somebody else's file, it needs a second look.
    #[inline(always)]
    fn refuse(
        self,
        outside: &mut Outside,
        me: Caller,
        fd: i32,
        step: Step,
        errno: Errno,
    ) -> Result<u32, Stop> {
        if self.is_alone {
            return Err(errno.into());
        }
        refuse_locked(outside, me.number(), fd, step, errno).unpack()
    }
}
/// Says `errno` when a look with the lock says it too. Otherwise something else is there by now, and the call begins anew.
#[inline(never)]
fn refuse_locked(
    outside: &mut Outside,
    caller: u32,
    fd: i32,
    step: Step,
    errno: Errno,
) -> Packed<Result<u32, Stop>> {
    let me = Caller::of(caller);
    Packed::new(lock::with(outside, me.worker, |locked| {
        let file = opened(me, fd, step)?;
        let kind = file.row().kind().get();
        let is_so = match errno {
            Errno::EINVAL => matches!(Behind::of(kind), Behind::Epoll | Behind::Process),
            // What `O_PATH` opened may not be read, and that comes first.
            Errno::EISDIR => may_read(file) && kind == Some(FileKind::Directory),
            _ => !may_read(file),
        };
        Err(if is_so {
            errno.into()
        } else {
            changed(locked.quiet(), file.row()).into()
        })
    }))
}
#[inline(always)]
fn may_read(file: FileId) -> bool {
    file.row().flags().get().may_read()
}
#[inline(always)]
fn read_stored(
    outside: &mut Outside,
    me: Caller,
    look: Look,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    if look.file.row().kind().is(FileKind::Device) {
        return read_a_device(outside, me, look, fd, bytes, step);
    }
    read_file(outside, me, look, fd, bytes, step)
}
#[inline(always)]
fn read_a_device(
    outside: &mut Outside,
    me: Caller,
    look: Look,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    if !may_read(look.file) {
        return look.refuse(outside, me, fd, step, Errno::EBADF);
    }
    step_of_device(outside, me, look, fd, bytes, step)
}
/// A directory has only entries.
#[inline(always)]
fn read_directory(
    outside: &mut Outside,
    me: Caller,
    look: Look,
    fd: i32,
    step: Step,
) -> Result<u32, Stop> {
    let errno = if may_read(look.file) {
        Errno::EISDIR
    } else {
        Errno::EBADF
    };
    look.refuse(outside, me, fd, step, errno)
}
/// `pread`: from `position` on, and the position of the open file stays where it is.
#[unsafe(no_mangle)]
pub extern "C" fn read_at(caller: u32, fd: i32, position: f64, bytes: u32, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    access::begin_step(me.area());
    let step = Step(how);
    let is_alone = me.is_alone();
    let file = match opened(me, fd, step) {
        Ok(file) => file,
        Err(refusal) => return Err::<u32, Refusal>(refusal).into(),
    };
    let look = Look { file, is_alone };
    // Not a `match`, for the same reason as in `write`.
    let kind = file.row().kind().get();
    if kind == Some(FileKind::Regular) {
        return read_at_place(&mut outside, me, look, fd, position, bytes, step).into();
    }
    if kind == Some(FileKind::Computed) {
        return proc::read(caller, fd, position, bytes, step);
    }
    if kind == Some(FileKind::Image) {
        return read_in_image(&mut outside, caller, fd, Spot(position), bytes, step);
    }
    read_at_no_place(&mut outside, me, look, kind, fd, bytes, step).into()
}
/// What has no places in it, and a directory.
#[inline(always)]
fn read_at_no_place(
    outside: &mut Outside,
    me: Caller,
    look: Look,
    kind: Option<FileKind>,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    if kind == Some(FileKind::Device) {
        return read_a_device(outside, me, look, fd, bytes, step);
    }
    if kind == Some(FileKind::Directory) {
        return read_directory(outside, me, look, fd, step);
    }
    // Linux checks for a stream before checking which end the caller opened.
    let check = |quiet: Option<Quiet>, file: FileId, kind| -> Result<u32, Refusal> {
        if matches!(kind, Some(FileKind::PipeWrite | FileKind::Fifo)) {
            return Err(Errno::ESPIPE.into());
        }
        if !may_read(file) {
            return Err(Errno::EBADF.into());
        }
        // A pidfd and an epoll both refuse read, but only the pidfd refuses pread with EINVAL.
        if kind == Some(FileKind::Process) {
            return Err(Errno::EINVAL.into());
        }
        Behind::of(kind).stored_or(quiet, file.row(), Errno::ESPIPE)?;
        // A sibling put a file with positions there. Begin again with that file.
        Err(ANOTHER_BY_NOW)
    };
    if look.is_alone {
        let told = check(None, look.file, kind);
        if !matches!(told, Err(ANOTHER_BY_NOW)) {
            return Ok(told?);
        }
    }
    let told = lock::with(outside, me.worker, |locked| {
        let file = opened(me, fd, step)?;
        check(Some(locked.quiet()), file, file.row().kind().get())
    });
    Ok(told?)
}
#[inline(always)]
fn read_at_place(
    outside: &mut Outside,
    me: Caller,
    look: Look,
    fd: i32,
    position: f64,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    let own = look.own();
    if own.is_some_and(|file| !may_read(file)) {
        return Err(Errno::EBADF.into());
    }
    let mut tries = 0;
    loop {
        let copied = if let Some(file) = own
            && tries < TRIES
            && !is_heard(told::READ)
            && let Some(reader) = Reader::of(file)
            && !reader.marked()
        {
            reader.look_at(me, position, bytes)
        } else {
            lock::with_hot(outside, me.worker, |locked| {
                let file = opened(me, fd, step)?;
                can_go_on(locked.quiet(), file)?;
                keep(locked, me, file, step);
                let reader = Reader::with_bytes(locked.quiet(), file);
                let count = reader.under_lock(locked.quiet(), me, position, bytes)?;
                if count & moved::NEEDS_MORE != 0 {
                    hold(locked, me, file);
                }
                reader.tell(locked, count, step);
                Ok(count)
            })
        };
        match copied {
            Ok(count) => return Ok(count),
            Err(Halt::Refused(refusal)) => {
                return Err(stop_of(refusal.into(), outside, me, fd, step));
            }
            Err(Halt::Torn(())) => tries += 1,
            Err(Halt::Cold(page)) => {
                let read = Wanted {
                    spot: Spot(position),
                    bytes,
                };
                return read.without(outside, me, fd, step, page);
            }
        }
    }
}
/// The same for a file that this Worker has open without a descriptor, so nobody else closes it. For pages that are only on disk
/// this says [`Refusal::Needs`].
#[inline(always)]
pub fn read_behind(
    outside: &mut Outside,
    me: Caller,
    handle: HandleId,
    position: f64,
    bytes: u32,
) -> Result<u32, Refusal> {
    let reader = Reader::behind(handle).ok_or(Errno::EBADF)?;
    if !reader.is_file() {
        return Err(Errno::EBADF.into());
    }
    let mut tries = 0;
    loop {
        let copied = if tries < TRIES && !reader.marked() {
            reader.look_at(me, position, bytes)
        } else {
            lock::with(outside, me.worker, |locked| {
                reader.inode.with_bytes(locked.quiet());
                reader
                    .under_lock(locked.quiet(), me, position, bytes)
                    .map(|count| count & !moved::NEEDS_MORE)
            })
        };
        match copied {
            Ok(count) => return Ok(count),
            Err(Halt::Refused(refusal)) => return Err(refusal),
            Err(Halt::Torn(())) => tries += 1,
            Err(Halt::Cold(page)) => {
                // The sequence check (or the lock) covers the prefix already on the stage.
                // The start keeps it across waits and checks the version after the last byte.
                if page > page_index(position) {
                    return Ok((page as f64 * PAGE_BYTES as f64 - position) as u32);
                }
                return Err(need_from(reader.inode, page, position, bytes).note(me.area()));
            }
        }
    }
}
/// A program of the system image is read where it is, by somebody who has opened it only for that. JavaScript copies the bytes before this
/// looks at the open file with the lock, because it can't do so afterwards. That is as good: nobody ever changes the image.
///
/// When a program has written to the file since, it has contents of its own, and from here on they are what this open file reads, as on
/// Linux. When the page has replaced the program, it is still the one that was opened.
#[inline(never)]
fn read_in_image(
    outside: &mut Outside,
    caller: u32,
    fd: i32,
    place: Spot,
    bytes: u32,
    step: Step,
) -> Reply {
    copy_from_image(outside, Caller::of(caller), fd, place, bytes, step).into()
}
#[inline(always)]
fn copy_from_image(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    place: Spot,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    let is_at_position = place.is_position();
    // The page has no image here.
    if me.worker == Owner::PAGE {
        return Err(Refusal::NotHere.into());
    }
    for _ in 0..TRIES {
        let file = opened(me, fd, step)?.row();
        let program = ProgramId::from_word(file.aux().get());
        let Some(program) = program.filter(|_| file.kind().is(FileKind::Image)) else {
            break;
        };
        // A missing handle can be a concurrent close. Confirm it under the lock before retrying.
        let shown = file.handle().get().map(|handle| {
            let from = place.start(handle.row());
            let size = host::show(outside, program, from, bytes.min(STAGE_BYTES));
            (from, size)
        });
        let read = lock::with(outside, me.worker, |locked| {
            let file = opened(me, fd, step)?;
            let row = file.row();
            // What another thread has put there may have no position at all.
            if !row.kind().is(FileKind::Image) || !row.aux().is(program.word()) {
                row.open_kind(locked.quiet());
                return Ok(None);
            }
            let reader = Reader::checked(locked.quiet(), file);
            let Some((from, size)) = shown else {
                return Ok(None);
            };
            if is_at_position && reader.position.get() != from {
                return Ok(None);
            }
            if !row.flags().get().may_read() {
                return Err(Refusal::from(Errno::EBADF));
            }
            if reader.row.aux().is(0) {
                locked.set(row.kind(), FileKind::Regular);
                locked.set(row.aux(), 0);
                return Ok(None);
            }
            keep(locked, me, file, step);
            let count = (size - from).max(0.0).min(bytes.min(STAGE_BYTES) as f64) as u32;
            if is_at_position {
                let whole = whole(me, from, bytes, count, size);
                locked.set(reader.position, from + whole as f64);
            }
            reader.tell(locked, count, step);
            Ok(Some(count))
        })?;
        if let Some(count) = read {
            return Ok(count);
        }
    }
    // It is an open file of another kind now, or somebody moves its position all the time. The call is made again.
    Err(ANOTHER_BY_NOW.into())
}
/// A device doesn't change, so nobody needs the lock to read it. But another thread may put something else at the descriptor
/// meanwhile, and then the number may have been that of somebody else's device. So with other threads the bytes count only once a look
/// with the lock has found this device there.
#[inline(always)]
fn step_of_device(
    outside: &mut Outside,
    me: Caller,
    look: Look,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    let number = look.file.row().aux().get();
    let count = read_device(outside, me, number, bytes);
    if look.is_alone {
        return Ok(count);
    }
    confirm_device(outside, me.number(), fd, step, number, count).unpack()
}
/// A function of its own: inside of `read` it would need a stack in memory. Answers `count`, what the step has brought. The first of
/// several steps keeps the device for the others.
#[inline(never)]
fn confirm_device(
    outside: &mut Outside,
    caller: u32,
    fd: i32,
    step: Step,
    number: i32,
    count: u32,
) -> Packed<Result<u32, Stop>> {
    let me = Caller::of(caller);
    Packed::new(lock::with(outside, me.worker, |locked| {
        let file = opened(me, fd, step)?;
        if !is_device(file, number) {
            return Err(changed(locked.quiet(), file.row()).into());
        }
        if count > 0 {
            keep(locked, me, file, step);
        }
        Ok(count)
    }))
}
/// Whether this is the device with this number, open for reading.
#[inline(always)]
fn is_device(file: FileId, number: i32) -> bool {
    let row = file.row();
    row.kind().is(FileKind::Device) && row.aux().is(number) && row.flags().get().may_read()
}
/// One that has nothing, or only zeros. JavaScript has the random ones. A file that is closed meanwhile can have any number here, and
/// then the caller drops what this brings.
#[inline(always)]
fn read_device(outside: &Outside, me: Caller, number: i32, bytes: u32) -> u32 {
    let count = bytes.min(STAGE_BYTES);
    match abi::Numbered::from_number(number) {
        Some(Device::Null) => return 0,
        Some(Device::Random | Device::Urandom) => host::random(outside, count),
        Some(Device::Zero | Device::Full | Device::Tty) | None => {
            me.area().stage().part(0, count).clear();
        }
    }
    count
}

#[inline(always)]
fn read_file(
    outside: &mut Outside,
    me: Caller,
    look: Look,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    let own = look.own();
    if own.is_some_and(|file| !may_read(file)) {
        return Err(Errno::EBADF.into());
    }
    let mut tries = 0;
    loop {
        // Another process may have the file too, and move its position. And whoever watches files has to hear of the read, which is a
        // change of the tables.
        let copied = if let Some(file) = own
            && tries < TRIES
            && file.row().refs().is(1)
            && !is_heard(told::READ)
            && let Some(reader) = Reader::of(file)
            && !reader.marked()
        {
            reader.step_alone(me, bytes)
        } else {
            step_shared(outside, me, fd, bytes, step)
        };
        match copied {
            Ok(count) => return Ok(count),
            Err(Halt::Refused(refusal)) => {
                return Err(stop_of(refusal.into(), outside, me, fd, step));
            }
            Err(Halt::Torn(())) => tries += 1,
            Err(Halt::Cold(page)) => {
                let read = Wanted {
                    spot: AT_POSITION,
                    bytes,
                };
                return read.without(outside, me, fd, step, page);
            }
        }
    }
}

/// What a step of a read still wants, from the position of the open file on or from a place.
#[derive(Clone, Copy)]
struct Wanted {
    spot: Spot,
    bytes: u32,
}
impl Wanted {
    /// This page of the step is only on disk. The step brings what is there before it, or the call waits for the page. When the disk
    /// cannot bring it, the whole read ends before it, and the next one gets the error.
    #[inline(always)]
    fn without(
        self,
        outside: &mut Outside,
        me: Caller,
        fd: i32,
        step: Step,
        page: u32,
    ) -> Result<u32, Stop> {
        // Another thread may have closed the file since the look, and then no handle in its row says nothing of whatever that is for by
        // now. The call begins anew.
        let reader = Reader::of(opened(me, fd, step)?).ok_or(ANOTHER_BY_NOW)?;
        let from = self.spot.start(reader.handle.row());
        let begin = page_index(from);
        let mut missing = page;
        let is_last = begin < page && is_lost(me, step, reader.inode, page);
        if is_last || ends_before(me, step, reader.inode, begin, page) {
            match self
                .before(outside, me.number(), fd, step, page, is_last)
                .unpack()
            {
                Ok(count) => return Ok(count),
                Err(Halt::Refused(refusal)) => {
                    return Err(stop_of(refusal.into(), outside, me, fd, step));
                }
                // That one has left meanwhile.
                Err(Halt::Cold(page)) => missing = page,
                Err(Halt::Torn(())) => {}
            }
        }
        let wanted = pages_from(missing, from, self.bytes);
        // What came with it may have pushed it out again. So now it comes with no more than the read wants.
        let more = if came_before(me, step, reader.inode, missing) {
            0
        } else {
            ahead(reader.row, missing, wanted)
        };
        Err(ask_for(outside, me, fd, step, missing, wanted + more))
    }
    /// The step up to this page. With [`moved::NEEDS_MORE`] beside the count, because it is not the end of the file. `is_last`: the
    /// call is over with it all the same, and leaves nothing to other steps.
    #[inline(never)]
    fn before(
        self,
        outside: &mut Outside,
        caller: u32,
        fd: i32,
        step: Step,
        page: u32,
        is_last: bool,
    ) -> Packed<Result<u32, Halt>> {
        let me = Caller::of(caller);
        Packed::new(lock::with(outside, me.worker, |locked| {
            let file = opened(me, fd, step)?;
            can_go_on(locked.quiet(), file)?;
            let reader = Reader::with_bytes(locked.quiet(), file);
            let from = self.spot.start(reader.handle.row());
            let there = page as f64 * PAGE_BYTES as f64 - from;
            // Another thread has moved the position.
            if there < 1.0 || there >= self.bytes as f64 {
                return Err(Halt::Torn(()));
            }
            let part = there as u32;
            let result = reader.under_lock(locked.quiet(), me, from, part)?;
            let count = result & !moved::NEEDS_MORE;
            keep(locked, me, file, step);
            if self.spot.is_position() {
                let left = if is_last { 0 } else { self.bytes - count };
                let rest = leave(me, from + count as f64, left, reader.row.size().get());
                locked.set(reader.position, from + (count + rest) as f64);
            }
            reader.tell(locked, count, step);
            if result == count && (count != part || is_last) {
                return Ok(count);
            }
            hold(locked, me, file);
            Ok(count | moved::NEEDS_MORE)
        }))
    }
}
/// What a read of `bytes` from `position` on needs, when the page `first` is the first one that is not here.
#[inline(always)]
pub(crate) fn need_from(inode: InodeId, first: u32, position: f64, bytes: u32) -> Need {
    // Under pressure, reading ahead can evict the page we asked for.
    if head().pages_left().get() < (page_count() >> 2) as i32 {
        return Need::Page(inode, first);
    }
    Need::Pages(inode, first, pages_from(first, position, bytes))
}
/// On so many pages is what a read of `bytes` from `position` on wants, from the page `first` on.
#[inline(always)]
fn pages_from(first: u32, position: f64, bytes: u32) -> u32 {
    /// The disk is asked for so much of a file at once. The pages of more might not fit in memory together.
    const LONGEST: u32 = 1 << 20;
    const MOST: u32 = LONGEST / PAGE_BYTES;
    let last = page_index(position + (bytes.min(LONGEST) - 1) as f64);
    // Another thread may have moved the position.
    (last.saturating_sub(first) + 1).min(MOST)
}
/// How many pages more the disk brings with the `wanted` ones from `first` on, so that the next reads need not wait for it.
///
/// The pages in memory right before the missing one tell how the file is read. Whoever goes through it has left many there, and asks
/// for as many again, so the number doubles with each question. The file needs no word for its readers, and several of them don't
/// disturb each other. Linux does this for a miss that its state of the open file doesn't explain (`page_cache_sync_ra`). It asks for
/// `wanted` more than that, which costs reads of a few pages at any place more than it gives the others.
///
/// A read at any place mostly finds none or one there, and gets only its own. But whoever reads many parts of a file, each in a row,
/// gets up to as many pages behind each part as it has, and may never want them.
#[inline(always)]
fn ahead(row: &Inode, first: u32, wanted: u32) -> u32 {
    /// The disk Worker brings no more at once.
    const MOST: u32 = MOST_EXPECTED;
    /// Of the free pages no question takes more than one of so many for what nobody has asked for yet. When nearly all pages have
    /// changes that the disk doesn't have, the last free ones are for those who need them.
    const SHARE: u32 = 16;
    let free = head().pages_left().get().max(0) as u32;
    let most = MOST.min(free / SHARE);
    if most <= wanted {
        return 0;
    }
    let left = pages_of(row.size().get()).saturating_sub(first);
    let all = in_memory_before(row, first, most).min(left);
    all.saturating_sub(wanted)
}
/// How many pages in a row are in memory before this one. It doesn't count further than to `most`.
#[inline(always)]
fn in_memory_before(row: &Inode, page: u32, most: u32) -> u32 {
    let most = most.min(page);
    for back in 0..most {
        if !matches!(place_of(row, page - back - 1), Place::In(_)) {
            return back;
        }
    }
    most
}
/// The file behind an open file.
#[derive(Clone, Copy)]
pub struct Reader {
    handle: HandleId,
    pub inode: InodeId,
    row: &'static Inode,
    position: &'static Word<f64>,
}
impl Reader {
    /// Under the lock the row stays that of this file, so one without a handle is broken. Without the lock it may just be closing.
    #[inline(always)]
    pub fn checked(quiet: Quiet, file: FileId) -> Reader {
        let handle = file.row().open_handle(quiet);
        Self::new(handle, handle.open_inode(quiet))
    }
    /// The same for a file with contents of its own.
    #[inline(always)]
    pub fn with_bytes(quiet: Quiet, file: FileId) -> Reader {
        let handle = file.row().open_handle(quiet);
        Self::new(handle, handle.open_bytes(quiet))
    }
    #[inline(always)]
    fn of(file: FileId) -> Option<Reader> {
        Self::behind(file.row().handle().get()?)
    }
    #[inline(always)]
    fn behind(id: HandleId) -> Option<Reader> {
        match id.row().node().get()? {
            Node::Stored(inode) => Some(Self::new(id, inode)),
            Node::Computed(_) => None,
        }
    }
    #[inline(always)]
    fn new(handle: HandleId, inode: InodeId) -> Reader {
        Reader {
            handle,
            inode,
            row: inode.row(),
            position: handle.row().position(),
        }
    }
    #[inline(always)]
    pub fn is_file(self) -> bool {
        self.row.mode().get().is(FileType::File)
    }
    /// Whoever watches the file hears once of the whole call.
    #[inline(always)]
    fn tell(self, me: Locked, count: u32, step: Step) {
        if count > 0 && !step.is_later() {
            tell_open(me, told::READ, self.inode, self.handle);
        }
    }
    #[inline(always)]
    fn marked(self) -> bool {
        self.row.mode().get().has(mode_flag::MEMORY_OBJECT)
    }
    /// A prefix ending at a mapping boundary continues like the prefix of
    /// a cold read. Reserve the position for the whole call just once.
    #[inline(always)]
    fn under_lock(self, quiet: Quiet, me: Caller, from: f64, bytes: u32) -> Result<u32, Halt> {
        let count = match access::read(quiet, me, self.inode, from, bytes)? {
            Source::Home(count) => count,
            Source::Pages(count) => self.copy(me.area().stage(), from, count)?,
        };
        if count < bytes.min(STAGE_BYTES) && from + (count as f64) < self.row.size().get() {
            return Ok(count | moved::NEEDS_MORE);
        }
        Ok(count)
    }
    /// Without the lock: nobody else has this open file.
    #[inline(always)]
    fn step_alone(self, me: Caller, bytes: u32) -> Result<u32, Halt> {
        let position = self.position.get();
        let count = self.look_at(me, position, bytes)?;
        let whole = whole(me, position, bytes, count, self.row.size().get());
        self.position.without_lock().put(position + whole as f64);
        Ok(count)
    }
    /// Without the lock too. Whoever asks makes sure that nobody closes the file meanwhile.
    #[inline(always)]
    fn look_at(self, me: Caller, position: f64, bytes: u32) -> Result<u32, Halt> {
        let seen = self.row.seq().load();
        // A type that is wrong for good is found with the lock.
        if !self.is_file() {
            return Err(Halt::Torn(()));
        }
        let copied = self.copy(me.area().stage(), position, bytes);
        me.area().fence().settle_loads();
        // What was read holds together only if nothing has changed since then.
        if seen & 1 != 0 || self.row.seq().load() != seen || self.marked() {
            return Err(Halt::Torn(()));
        }
        copied
    }
    /// Copies what one step brings from `from` on to `stage`, unless a page of it is only on disk. Marks the pages as used.
    #[inline(always)]
    pub(crate) fn copy(self, stage: &Bytes, from: f64, bytes: u32) -> Result<u32, Halt> {
        let left = self.row.size().get() - from;
        // A position is a number for JavaScript, so it could be none.
        if left <= 0.0 || left.is_nan() {
            return Ok(0);
        }
        let most = bytes.min(STAGE_BYTES);
        let count = if left < most as f64 {
            left as u32
        } else {
            most
        };
        // The page has replaced the file since it was opened. The old bytes are gone, and nobody has asked for the new ones. A page that
        // is there is of those before, or of a copy that isn't whole.
        if !self.row.aux().is(0) {
            return Err(Errno::EIO.into());
        }
        let can_leave = has_disk_worker();
        let mut index = page_index(from);
        let mut offset = page_offset(from, index);
        let mut done = 0;
        while done < count {
            let part = (PAGE_BYTES - offset).min(count - done);
            let to = stage.part(done, part);
            match place_of(self.row, index) {
                Place::OnDisk => return Err(Halt::Cold(index)),
                Place::Hole => to.clear(),
                Place::In(page) => {
                    to.take(page.bytes().part(offset, part));
                    if can_leave {
                        mark_used(page);
                    }
                }
            }
            done += part;
            offset = 0;
            index += 1;
        }
        Ok(count)
    }
}
/// How far the position goes: over all that the read wants and the file, of this `size`, has. Its first step, from `from` on, has brought
/// `count` bytes, and the Worker's area says what is left for the others.
#[inline(always)]
fn whole(me: Caller, from: f64, bytes: u32, count: u32, size: f64) -> u32 {
    if bytes <= STAGE_BYTES || count < STAGE_BYTES {
        return count;
    }
    let begin = from + count as f64;
    count + leave(me, begin, bytes - count, size)
}
/// How many bytes the later steps have, up to the end of the file.
#[inline(always)]
fn leave(me: Caller, begin: f64, bytes: u32, size: f64) -> u32 {
    let there = (size - begin).max(0.0);
    let rest = there.min(bytes as f64) as u32;
    me.area().position().put(begin);
    me.area().rest().put(rest);
    rest
}
/// With the lock: whether what is at the descriptor by now is still a file, and may be read.
#[inline(always)]
fn can_go_on(quiet: Quiet, file: FileId) -> Result<(), Halt> {
    if !file.row().kind().is(FileKind::Regular) {
        return Err(changed(quiet, file.row()).into());
    }
    if !may_read(file) {
        return Err(Errno::EBADF.into());
    }
    Ok(())
}
/// Nobody writes a file, moves its position or closes it while the lock is taken. Whoever watches the file hears of the read.
#[inline(always)]
fn step_shared(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Result<u32, Halt> {
    lock::with_hot(outside, me.worker, |locked: Locked| {
        let file = opened(me, fd, step)?;
        can_go_on(locked.quiet(), file)?;
        let reader = Reader::with_bytes(locked.quiet(), file);
        let from = reader.position.get();
        let result = reader.under_lock(locked.quiet(), me, from, bytes)?;
        let count = result & !moved::NEEDS_MORE;
        keep(locked, me, file, step);
        let whole = if result != count {
            hold(locked, me, file);
            count
                + leave(
                    me,
                    from + count as f64,
                    bytes - count,
                    reader.row.size().get(),
                )
        } else {
            whole(me, from, bytes, count, reader.row.size().get())
        };
        locked.set_hot(reader.position, from + whole as f64);
        reader.tell(locked, count, step);
        Ok(result)
    })
}
/// One that was just loaded for this very read has to be read once more before it counts. Only a hint for the disk Worker.
#[inline(always)]
pub fn mark_used(page: PageId) {
    let used = page.row().used();
    let before = used.get();
    if before <= 0 {
        used.put(before + 1);
    }
}

/// How many bytes the first step of a long read or write in this Worker has left to the others. They move them with [`read_at`] or
/// at that place too, from [`rest_at`] on. `NotHere` for what has no places: there the next step is as the first one.
#[unsafe(no_mangle)]
pub extern "C" fn rest(caller: u32) -> LongAnswer {
    let rest = match Caller::of(caller).area().rest().get() {
        NO_FILE => Err(Refusal::NotHere),
        bytes => Ok(bytes as u64),
    };
    rest.into()
}
#[unsafe(no_mangle)]
pub extern "C" fn rest_at(caller: u32) -> f64 {
    Caller::of(caller).area().position().get()
}
/// The end of a long read or write that has come only up to `end`, and not to `whole`, where its first step has put the position. That goes
/// back, unless somebody has moved it since.
#[unsafe(no_mangle)]
pub extern "C" fn leave_position(caller: u32, fd: i32, whole: f64, end: f64, how: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let file = opened(me, fd, Step(how))?;
        let kind = file.row().kind();
        // The descriptor has changed since the transfer. There is no position to give back.
        if !kind.is(FileKind::Regular) && !kind.is(FileKind::Image) {
            return Ok(());
        }
        let position = Reader::checked(locked.quiet(), file).position;
        if position.get() == whole {
            locked.set(position, end);
        }
        Ok(())
    })
    .into()
}
