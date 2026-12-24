//! `read`, and the reading of files. As in TypeScript, a reader takes no lock: it looks at the file's sequence word, copies to
//! the stage, and looks again. So what comes to the program is of this file, and one step shows one state of it. A long read
//! has several steps, and another process may write between two of them, as on Linux, which copies page by page.
//!
//! A position that another process has too moves under the lock, together with the copy. A later step goes on only where the one
//! before has stopped: when somebody else has read on, the call ends with what it has. So what one read gets is in one piece.
//!
//! A page that is only on disk is asked for as TypeScript does it, in the row that each process has for that. The disk Worker
//! answers and wakes whoever waits.
use crate::calls::{Behind, Caller, begin};
use crate::held::{Step, opened};
use crate::notices::{is_heard, tell_open};
use crate::pipes;
use crate::waits::wait_on;
use crate::{events, notices, signal_files, sockets, timers};
use abi::layout::{Errno, FileKind, FileType, LoadState, store, told};
use abi::{Refusal, Reply, Stop};
use ground::Cut;
use ground::bytes::Bytes;
use ground::ids::{FileId, HandleId, InodeId, PageId, Slot, WorkerId};
use ground::lock::{self, Ending, Locked, Outside};
use ground::packed::Packed;
use ground::tables::area::STAGE_BYTES;
use ground::tables::global;
use ground::tables::store::{Inode, Load, PAGE_BYTES, PAGE_WORDS, Place, head};
use ground::word::Word;

const DIRECT: u32 = store::DIRECT_PAGES as u32;
const TRIES: u32 = 64;

/// Up to `bytes` onto the stage, and how many. `bytes` is all that the call still wants, which may be more than one step brings.
#[unsafe(no_mangle)]
pub extern "C" fn read(caller: u32, fd: i32, bytes: u32, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    read_to_stage(&mut outside, caller, me, fd, bytes, Step(how)).into()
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
    let kind = file.row().kind();
    if !kind.is(FileKind::Regular) {
        return match Behind::of(kind.get()) {
            Behind::Event => events::read(outside, caller, fd, bytes, step).unpack(),
            Behind::Timer => timers::read(outside, caller, fd, bytes, step).unpack(),
            Behind::Signals => signal_files::read(outside, caller, fd, bytes, step).unpack(),
            Behind::Socket => sockets::read(outside, caller, fd, bytes, step).unpack(),
            Behind::Watching => notices::read(outside, caller, fd, bytes, step).unpack(),
            Behind::Epoll | Behind::Process => Err(Errno::EINVAL.into()),
            _ => pipes::read(outside, me, fd, bytes, step),
        };
    }
    // Another thread could close it meanwhile.
    if !file.row().flags().get().may_read() || !me.is_alone() {
        return Err(Refusal::NotHere.into());
    }
    read_file(outside, me, file, bytes, step)
}

/// Why a step has brought nothing.
#[derive(Clone, Copy)]
enum Halt {
    Refused(Refusal),
    /// Somebody was changing the file. Look again.
    Torn,
    /// This page of the file is only on disk.
    Cold(u32),
}
impl From<Refusal> for Halt {
    #[inline(always)]
    fn from(refusal: Refusal) -> Halt {
        Halt::Refused(refusal)
    }
}
impl Ending for Halt {
    #[inline(always)]
    fn takes_back(self) -> bool {
        true
    }
}
#[inline(always)]
fn read_file(
    outside: &mut Outside,
    me: Caller,
    file: FileId,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    let reader = Reader::of(file)?;
    let is_shared = file.row().refs().get() > 1 || is_heard(told::READ);
    for _ in 0..TRIES {
        let copied = if is_shared {
            reader.step_shared(outside, me, bytes, step)
        } else {
            reader.step_alone(me, bytes)
        };
        match copied {
            Ok(count) => return Ok(count),
            Err(Halt::Refused(refusal)) => return Err(refusal.into()),
            Err(Halt::Torn) => {}
            Err(Halt::Cold(page)) => ask(outside, me, reader, page, bytes)?,
        }
    }
    Err(Refusal::NotHere.into())
}

/// The file behind an open file.
#[derive(Clone, Copy)]
struct Reader {
    handle: HandleId,
    inode: InodeId,
    row: &'static Inode,
    position: &'static Word<f64>,
}
impl Reader {
    #[inline(always)]
    fn of(file: FileId) -> Result<Reader, Refusal> {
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
    fn is_file(self) -> bool {
        self.row.mode().get().is(FileType::File)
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
    /// Nobody writes a file or moves its position while the lock is taken. Whoever watches the file hears of it.
    #[inline(always)]
    fn step_shared(
        self,
        outside: &mut Outside,
        me: Caller,
        bytes: u32,
        step: Step,
    ) -> Result<u32, Halt> {
        lock::with(outside, me.worker, |locked: Locked| {
            let last = me.area().position();
            if !self.is_file() {
                return Err(Halt::Refused(Refusal::NotHere));
            }
            // Somebody else has read on.
            if step.is_later() && self.position.get() != last.get() {
                return Ok(0);
            }
            let count = self.copy(me.area().stage(), bytes)?;
            let position = self.position.get() + count as f64;
            locked.set(self.position, position);
            last.put(position);
            // Once for the whole call.
            if count > 0 && !step.is_later() {
                tell_open(locked, told::READ, self.inode, self.handle);
            }
            Ok(count)
        })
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
        let mut offset = (from - index as f64 * PAGE_BYTES as f64) as u32 % PAGE_BYTES;
        let mut done = 0;
        while done < count {
            let part = (PAGE_BYTES - offset).min(count - done);
            let to = stage.part(done, part);
            match self.page(index) {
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
    /// Where a part of the file is. The numbers on the way may be torn, so each is cut to one that exists.
    #[inline(always)]
    fn page(self, index: u32) -> Place {
        if index < DIRECT {
            return self.row.direct().at(index).get();
        }
        let rest = index - DIRECT;
        if rest < PAGE_WORDS {
            return within(self.row.indirect().get(), rest);
        }
        let rest = rest - PAGE_WORDS;
        within(within(self.row.double().get(), rest / PAGE_WORDS), rest)
    }
}
#[inline(always)]
fn page_index(position: f64) -> u32 {
    (position / PAGE_BYTES as f64) as u32
}
/// What a page of places says at `index`, which is cut to one page. A hole has only holes, and so on.
#[inline(always)]
fn within(map: Place, index: u32) -> Place {
    match map {
        Place::Hole | Place::OnDisk => map,
        Place::In(page) => page.map().at(index).get(),
    }
}
/// One that was just loaded for this very read has to be read once more before it counts. Only a hint for the disk Worker.
#[inline(always)]
fn mark_used(page: PageId) {
    let used = page.row().used();
    let before = used.get();
    if before <= 0 {
        used.without_lock().put(before + 1);
    }
}

// Asking the disk Worker

/// Has the disk Worker bring the page `first` of a file, and what the read wants after it. Then the file has to be looked at again.
#[inline(always)]
fn ask(
    outside: &mut Outside,
    me: Caller,
    reader: Reader,
    first: u32,
    bytes: u32,
) -> Result<(), Stop> {
    /// It is asked for so much of a file at once. The pages of more might not fit in memory together.
    const LONGEST: u32 = 1 << 20;
    let last = page_index(reader.position.get() + (bytes.min(LONGEST) - 1) as f64);
    let count = last.saturating_sub(first) + 1;
    ask_for(outside, me.worker, me.slot, reader.inode, first, count).unpack()
}
#[inline(never)]
fn ask_for(
    outside: &mut Outside,
    worker: WorkerId,
    slot: Slot,
    inode: InodeId,
    first: u32,
    count: u32,
) -> Packed<Result<(), Stop>> {
    Packed::new(ask_and_wait(outside, worker, slot, inode, first, count))
}
#[inline(always)]
fn ask_and_wait(
    outside: &mut Outside,
    worker: WorkerId,
    slot: Slot,
    inode: InodeId,
    first: u32,
    count: u32,
) -> Result<(), Stop> {
    let row = slot.load();
    let state = row.state().load();
    let is_same = row.inode().is(Some(inode)) && row.first().is(first);
    let has_failed = state == Some(LoadState::Done) && is_same && !row.errno().is(0);
    // An error, or no disk any more. TypeScript asks once more and says so.
    if has_failed || is_disk_gone() {
        return Err(Refusal::NotHere.into());
    }
    if state != Some(LoadState::Asked) {
        put_question(row, inode, first, count);
        // Either whoever loses the disk sees the question, or this sees that nobody will answer it.
        if is_disk_gone() {
            return Err(Refusal::NotHere.into());
        }
        head().disk_wake().without_lock().wake();
    }
    let seen = lock::with(outside, worker, |locked| {
        Ok::<_, Refusal>(wait_on(locked, slot, global::disk_wait()))
    })?;
    // It may have answered before it could see who waits, and then it wakes nobody.
    if row.state().load() == Some(LoadState::Asked) {
        Err(Stop::FromDisk(seen))
    } else {
        Ok(())
    }
}
/// The row is this process's own until its state says that it is asked.
#[inline(always)]
fn put_question(row: &Load, inode: InodeId, first: u32, count: u32) {
    row.inode().without_lock().put(Some(inode));
    row.first().without_lock().put(first);
    row.count().without_lock().put(count);
    row.state().without_lock().store(LoadState::Asked);
}
#[inline(always)]
fn is_disk_gone() -> bool {
    head().is_disk_gone().load()
}
/// A read that waited for the disk is over, whatever ended it. What the disk has answered was for it alone.
#[unsafe(no_mangle)]
pub extern "C" fn file_over(caller: u32) {
    let state = Caller::of(caller).slot.load().state();
    state
        .without_lock()
        .replace(LoadState::Done, LoadState::None);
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
