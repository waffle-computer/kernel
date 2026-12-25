//! `read`, and the reading of files. As in TypeScript, a reader takes no lock: it looks at the file's sequence word, copies to
//! the stage, and looks again. So what comes to the program is of this file, and one step shows one state of it. A long read
//! has several steps, and another process may write between two of them, as on Linux, which copies page by page.
//!
//! A position that another process has too moves under the lock, together with the copy. A later step goes on only where the one
//! before has stopped: when somebody else has read on, the call ends with what it has. So what one read gets is in one piece.
//!
//! For a page that is only on disk a read waits.
use crate::calls::{Behind, Caller, begin};
use crate::held::{Step, keep, opened};
use crate::loads::ask_for;
use crate::notices::{is_heard, tell_open};
use crate::pages::{Halt, page_index, page_offset, place_of};
use crate::{events, notices, pipes, signal_files, sockets, timers};
use abi::layout::{Device, Errno, FileKind, FileType, told};
use abi::{Refusal, Reply, Stop};
use ground::bytes::Bytes;
use ground::ids::{FileId, HandleId, InodeId, PageId};
use ground::lock::{self, Locked, Outside};
use ground::tables::area::STAGE_BYTES;
use ground::tables::store::{Inode, PAGE_BYTES, Place, head};
use ground::word::Word;

const TRIES: u32 = 64;

/// Up to `bytes` onto the stage, and how many. `bytes` is all that the call still wants, which may be more than one step brings.
#[unsafe(no_mangle)]
pub extern "C" fn read(caller: u32, fd: i32, bytes: u32, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    read_to_stage(&mut outside, caller, me, fd, bytes, Step(how)).into()
}
/// A read for no bytes at all. A descriptor of `inotify` refuses that when it has something to tell, and waits as long as it has
/// nothing. All others are for TypeScript.
#[unsafe(no_mangle)]
pub extern "C" fn read_nothing(caller: u32, fd: i32, how: u32) -> Reply {
    let (_, mut outside) = begin(caller);
    notices::read(&mut outside, caller, fd, 0, Step(how))
        .unpack()
        .into()
}
#[inline(always)]
fn read_to_stage(
    outside: &mut Outside,
    caller: u32,
    me: Caller,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    let file = opened(me, fd, step)?;
    let row = file.row();
    let kind = row.kind();
    if !kind.is(FileKind::Regular) && !kind.is(FileKind::Device) {
        return match Behind::of(kind.get()) {
            Behind::Event => events::read(outside, caller, fd, bytes, step).unpack(),
            Behind::Timer => timers::read(outside, caller, fd, bytes, step).unpack(),
            Behind::Signals => signal_files::read(outside, caller, fd, bytes, step).unpack(),
            Behind::Socket => sockets::read(outside, caller, fd, bytes, step, 0).unpack(),
            Behind::Watching => notices::read(outside, caller, fd, bytes, step).unpack(),
            Behind::Epoll | Behind::Process => Err(Errno::EINVAL.into()),
            _ => pipes::read(outside, me, fd, bytes, step),
        };
    }
    if !row.flags().get().may_read() {
        return Err(Refusal::NotHere.into());
    }
    if row.kind().is(FileKind::Device) {
        return Ok(read_device(me, row.aux().get(), bytes)?);
    }
    read_file(outside, me, fd, bytes, step)
}
/// One that has nothing, or only zeros. JavaScript has the random ones.
#[inline(always)]
fn read_device(me: Caller, number: i32, bytes: u32) -> Result<u32, Refusal> {
    match abi::Numbered::from_number(number) {
        Some(Device::Null) => Ok(0),
        Some(Device::Zero | Device::Full) => {
            let count = bytes.min(STAGE_BYTES);
            me.area().stage().part(0, count).clear();
            Ok(count)
        }
        Some(Device::Random | Device::Urandom | Device::Tty) | None => Err(Refusal::NotHere),
    }
}

#[inline(always)]
fn read_file(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    for _ in 0..TRIES {
        let file = opened(me, fd, step)?;
        // Another thread may close it at any moment, and then the row is somebody else's. And whoever watches files has to hear of
        // the read, which is a change of the tables.
        let is_alone = me.is_alone() && file.row().refs().is(1) && !is_heard(told::READ);
        let copied = if is_alone {
            Reader::of(file)?.step_alone(me, bytes)
        } else {
            step_shared(outside, me, fd, bytes, step)
        };
        match copied {
            Ok(count) => return Ok(count),
            Err(Halt::Refused(refusal)) => return Err(refusal.into()),
            Err(Halt::Torn) => {}
            Err(Halt::Cold(page)) => {
                let count = Reader::of(file)?.pages_from(page, bytes);
                return Err(ask_for(outside, me, fd, step, page, count));
            }
        }
    }
    Err(Refusal::NotHere.into())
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
    #[inline(always)]
    pub fn of(file: FileId) -> Result<Reader, Refusal> {
        let id = file.row().handle().get().ok_or(Refusal::NotHere)?;
        let handle = id.row();
        let inode = handle.inode().get().ok_or(Refusal::NotHere)?;
        Ok(Reader {
            handle: id,
            inode,
            row: inode.row(),
            position: handle.position(),
        })
    }
    #[inline(always)]
    pub fn is_file(self) -> bool {
        self.row.mode().get().is(FileType::File)
    }
    /// On so many pages is what a read of `bytes` wants, from the page `first` on.
    #[inline(always)]
    fn pages_from(self, first: u32, bytes: u32) -> u32 {
        /// The disk is asked for so much of a file at once. The pages of more might not fit in memory together.
        const LONGEST: u32 = 1 << 20;
        const MOST: u32 = LONGEST / PAGE_BYTES;
        let last = page_index(self.position.get() + (bytes.min(LONGEST) - 1) as f64);
        // Another thread may have moved the position.
        (last.saturating_sub(first) + 1).min(MOST)
    }
    /// Without the lock: nobody else has this open file.
    #[inline(always)]
    fn step_alone(self, me: Caller, bytes: u32) -> Result<u32, Halt> {
        let seen = self.row.seq().load();
        let copied = if self.is_file() {
            self.copy(me.area().stage(), bytes)
        } else {
            Err(Halt::Refused(Refusal::NotHere))
        };
        me.area().fence().settle_loads();
        // What was read holds together only if nothing has changed since then.
        if seen & 1 != 0 || self.row.seq().load() != seen {
            return Err(Halt::Torn);
        }
        let count = copied?;
        self.position
            .without_lock()
            .put(self.position.get() + count as f64);
        Ok(count)
    }
    /// Copies what one step brings to `stage`, unless a page of it is only on disk. Marks the pages as used.
    #[inline(always)]
    fn copy(self, stage: &Bytes, bytes: u32) -> Result<u32, Halt> {
        let from = self.position.get();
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
        let is_durable = head().is_durable().get();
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
                    if is_durable {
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
        let row = file.row();
        let last = me.area().position();
        if !row.kind().is(FileKind::Regular) || !row.flags().get().may_read() {
            return Err(Halt::Refused(Refusal::NotHere));
        }
        let reader = Reader::of(file)?;
        if !reader.is_file() {
            return Err(Halt::Refused(Refusal::NotHere));
        }
        // Somebody else has read on.
        if step.is_later() && reader.position.get() != last.get() {
            return Ok(0);
        }
        let count = reader.copy(me.area().stage(), bytes)?;
        keep(locked, me, file, step);
        let position = reader.position.get() + count as f64;
        locked.set_hot(reader.position, position);
        last.put(position);
        // Once for the whole call.
        if count > 0 && !step.is_later() {
            tell_open(locked, told::READ, reader.inode, reader.handle);
        }
        Ok(count)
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

/// Where the last step of a read in this Worker has left the position of its file. Whoever waits in the middle of one takes this
/// along, because the reads of others come to the same place.
#[unsafe(no_mangle)]
pub extern "C" fn left_at(caller: u32) -> f64 {
    Caller::of(caller).area().position().get()
}
/// The next step goes on only from there.
#[unsafe(no_mangle)]
pub extern "C" fn go_on_from(caller: u32, position: f64) {
    Caller::of(caller).area().position().put(position);
}
