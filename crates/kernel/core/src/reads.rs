//! `read`, and the reading of files. As in TypeScript, a reader takes no lock: it looks at the file's sequence word, copies to
//! the stage, and looks again. So what comes to the program is of this file, and one step shows one state of it. A long read
//! has several steps, and another process may write between two of them, as on Linux, which copies page by page.
//!
//! A position that another process has too moves under the lock, together with the copy. A later step goes on only where the one
//! before has stopped: when somebody else has read on, the call ends with what it has. So what one read gets is in one piece.
//!
//! For a page that is only on disk a read waits.
use crate::calls::{Caller, begin};
use crate::held::{Step, keep, opened};
use crate::loads::ask_for;
use crate::pages::{Halt, page_index, page_offset, place_of};
use crate::pipes;
use crate::timers;
use abi::layout::{Device, Errno, FileKind, FileType, told};
use abi::{Refusal, Reply, Stop};
use ground::bytes::Bytes;
use ground::ids::{FileId, InodeId, PageId};
use ground::lock::{self, Locked, Outside};
use ground::tables::area::STAGE_BYTES;
use ground::tables::store::{Inode, PAGE_BYTES, Place, head};
use ground::word::Word;

const TRIES: u32 = 64;

/// Up to `bytes` onto the stage, and how many. `bytes` is all that the call still wants, which may be more than one step brings.
#[unsafe(no_mangle)]
pub extern "C" fn read(caller: u32, fd: i32, bytes: u32, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    read_to_stage(&mut outside, me, fd, bytes, Step(how)).into()
}
#[inline(always)]
fn read_to_stage(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    let file = opened(me, fd, step)?;
    let row = file.row();
    match row.kind().get() {
        Some(FileKind::Regular | FileKind::Device) => {}
        Some(FileKind::Timer) => return timers::read(outside, me, fd, bytes, step),
        _ => return pipes::read(outside, me, fd, bytes, step),
    }
    // Whoever watches files wants to hear of reads.
    let is_usual = row.flags().get().may_read() && head().watched().get() & told::READ == 0;
    if !is_usual {
        return Err(Refusal::NotHere.into());
    }
    if row.kind().is(FileKind::Device) {
        return Ok(read_device(me, row.aux().get(), bytes)?);
    }
    read_file(outside, me, fd, bytes, step)
}
/// `pread`: from `position` on, and the position of the open file stays where it is.
#[unsafe(no_mangle)]
pub extern "C" fn read_at(caller: u32, fd: i32, position: f64, bytes: u32, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    read_at_place(&mut outside, me, fd, position, bytes, Step(how)).into()
}
#[inline(always)]
fn read_at_place(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    position: f64,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    let row = opened(me, fd, step)?.row();
    let is_usual = row.flags().get().may_read() && head().watched().get() & told::READ == 0;
    if !is_usual {
        return Err(Refusal::NotHere.into());
    }
    match row.kind().get() {
        Some(FileKind::Regular) => {}
        Some(FileKind::Device) => return Ok(read_device(me, row.aux().get(), bytes)?),
        Some(FileKind::Directory) => return Err(Errno::EISDIR.into()),
        Some(FileKind::PipeRead | FileKind::Terminal) => return Err(Errno::ESPIPE.into()),
        _ => return Err(Refusal::NotHere.into()),
    }
    for _ in 0..TRIES {
        let copied = if me.is_alone() {
            Reader::of(opened(me, fd, step)?)?.look_at(me, position, bytes)
        } else {
            lock::with(outside, me.worker, |locked| {
                let file = opened(me, fd, step)?;
                if !file.row().kind().is(FileKind::Regular) {
                    return Err(Halt::Refused(Refusal::NotHere));
                }
                keep(locked, me, file, step);
                Reader::of(file)?.copy_file(me.area().stage(), position, bytes)
            })
        };
        match copied {
            Ok(count) => return Ok(count),
            Err(Halt::Refused(refusal)) => return Err(refusal.into()),
            Err(Halt::Torn) => {}
            Err(Halt::Cold(page)) => {
                let count = pages_from(page, position, bytes);
                return Err(ask_for(outside, me, fd, step, page, count));
            }
        }
    }
    Err(Refusal::NotHere.into())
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
        // Another thread may close it at any moment, and then the row is somebody else's.
        let copied = if me.is_alone() && file.row().refs().is(1) {
            Reader::of(file)?.step_alone(me, bytes)
        } else {
            step_shared(outside, me, fd, bytes, step)
        };
        match copied {
            Ok(count) => return Ok(count),
            Err(Halt::Refused(refusal)) => return Err(refusal.into()),
            Err(Halt::Torn) => {}
            Err(Halt::Cold(page)) => {
                let count = pages_from(page, Reader::of(file)?.position.get(), bytes);
                return Err(ask_for(outside, me, fd, step, page, count));
            }
        }
    }
    Err(Refusal::NotHere.into())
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
/// The file behind an open file.
#[derive(Clone, Copy)]
pub struct Reader {
    pub inode: InodeId,
    row: &'static Inode,
    position: &'static Word<f64>,
}
impl Reader {
    #[inline(always)]
    pub fn of(file: FileId) -> Result<Reader, Refusal> {
        let handle = file.row().handle().get().ok_or(Refusal::NotHere)?.row();
        let inode = handle.inode().get().ok_or(Refusal::NotHere)?;
        Ok(Reader {
            inode,
            row: inode.row(),
            position: handle.position(),
        })
    }
    #[inline(always)]
    pub fn is_file(self) -> bool {
        self.row.mode().get().is(FileType::File)
    }
    /// Without the lock: nobody else has this open file.
    #[inline(always)]
    fn step_alone(self, me: Caller, bytes: u32) -> Result<u32, Halt> {
        let position = self.position.get();
        let count = self.look_at(me, position, bytes)?;
        self.position.without_lock().put(position + count as f64);
        Ok(count)
    }
    /// Without the lock too. Whoever asks makes sure that nobody closes the file meanwhile.
    #[inline(always)]
    fn look_at(self, me: Caller, position: f64, bytes: u32) -> Result<u32, Halt> {
        let seen = self.row.seq().load();
        let copied = self.copy_file(me.area().stage(), position, bytes);
        me.area().fence().settle_loads();
        // What was read holds together only if nothing has changed since then.
        if seen & 1 != 0 || self.row.seq().load() != seen {
            return Err(Halt::Torn);
        }
        copied
    }
    #[inline(always)]
    fn copy_file(self, stage: &Bytes, from: f64, bytes: u32) -> Result<u32, Halt> {
        if self.is_file() {
            self.copy(stage, from, bytes)
        } else {
            Err(Halt::Refused(Refusal::NotHere))
        }
    }
    /// Copies what one step brings from `from` on to `stage`, unless a page of it is only on disk. Marks the pages as used.
    #[inline(always)]
    fn copy(self, stage: &Bytes, from: f64, bytes: u32) -> Result<u32, Halt> {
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
/// Nobody writes a file, moves its position or closes it while the lock is taken.
#[inline(always)]
fn step_shared(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Result<u32, Halt> {
    lock::with(outside, me.worker, |locked: Locked| {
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
        let from = reader.position.get();
        let count = reader.copy(me.area().stage(), from, bytes)?;
        keep(locked, me, file, step);
        let position = from + count as f64;
        locked.set(reader.position, position);
        last.put(position);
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
