//! Pipes: `pipe`, `read` and `write`, and closing an end. Bytes go over the Worker's stage: `write` finds them there, and `read`
//! leaves them there. They get from there into the ring and back while the lock is taken, in one step with the count that says
//! so. So nobody reads a byte that is announced and not there yet, and a write of up to `PIPE_BUF` goes in whole or not at all.
use crate::calls::{Caller, begin};
use crate::events;
use crate::files::{free_descriptor, free_file};
use crate::held::{Step, keep, opened};
use crate::waits::{wait_if_it_may, wake_waiters};
use abi::layout::{Errno, FileKind, access, kept_rows, kernel, store};
use abi::{Answer, Refusal, Reply, Small, Stop};
use ground::bytes::Bytes;
use ground::free::Fresh;
use ground::ids::{BlockId, Fd, FileId, PipeId};
use ground::lock::{self, Locked, Outside, Quiet};
use ground::tables::area::STAGE_BYTES;
use ground::tables::files::{BlockOwner, Descriptor, File, FileFlags, Pipe, WaitList};
use ground::tables::global;

const PIPE_BUF: u32 = kernel::PIPE_BUF as u32;
const SMALL_BYTES: u32 = kernel::SMALL_PIPE_BYTES as u32;
// Giving back the blocks of all empty pipes writes down four words for each.
const _: () = assert!(store::UNDO_PAIRS > 4 * kernel::MOST_PIPES);
const _: () = assert!(STAGE_BYTES >= PIPE_BUF);

/// How many bytes are in it.
#[inline(always)]
fn held(row: &Pipe) -> u32 {
    row.head().get().wrapping_sub(row.tail().get())
}
/// Where the bytes of a pipe are.
#[inline(always)]
fn ring(pipe: PipeId) -> &'static Bytes {
    pipe.row()
        .block()
        .get()
        .map_or(pipe.small_ring(), BlockId::bytes)
}

// What `poll` asks

#[inline(always)]
pub fn has_bytes(pipe: PipeId) -> bool {
    held(pipe.row()) != 0
}
/// Nobody writes into it any more.
#[inline(always)]
pub fn is_over(pipe: PipeId) -> bool {
    pipe.row().writers().is(0)
}
/// Nobody reads from it any more.
#[inline(always)]
pub fn is_broken(pipe: PipeId) -> bool {
    pipe.row().readers().is(0)
}
/// Whether it takes a small write as a whole.
#[inline(always)]
pub fn has_room(me: Locked, pipe: PipeId) -> bool {
    let row = pipe.row();
    row.bytes().get() - held(row) >= PIPE_BUF || row.block().is(None) && has_spare_block(me)
}
/// The list of those who wait until it does. It is woken then, because somebody wants to know.
#[inline(always)]
pub fn wait_for_room(me: Locked, pipe: PipeId) -> &'static WaitList {
    let row = pipe.row();
    ask_for_room(me, row, PIPE_BUF);
    row.write_wait()
}

// Reading and writing

/// The pipe behind an open file that is this end of one, open for this. Anything else is not for here.
#[inline(always)]
fn end_of(row: &File, end: FileKind, is_open: bool) -> Result<PipeId, Refusal> {
    if row.kind().is(end) && is_open {
        Ok(row.pipe().get())
    } else {
        Err(Refusal::NotHere)
    }
}
/// A part of the ring from a position of the stream on, and what goes around its end.
#[inline(always)]
fn parts(pipe: PipeId, position: u32, count: u32) -> (&'static Bytes, &'static Bytes) {
    let bytes = pipe.row().bytes().get();
    let from = position & (bytes - 1);
    let first = count.min(bytes - from);
    let ring = ring(pipe);
    (ring.part(from, first), ring.part(0, count - first))
}

/// Up to `bytes` onto the stage. They are out of the pipe then, and belong to the caller. A call that has some already does not
/// wait for more.
#[inline(always)]
pub fn read(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    lock::with(outside, me.worker, |locked| {
        let file = opened(me, fd, step)?;
        let flags = file.row().flags().get();
        let pipe = end_of(file.row(), FileKind::PipeRead, flags.may_read())?;
        let row = pipe.row();
        let there = held(row);
        if there == 0 {
            let is_over = row.writers().is(0) || step.is_later();
            if is_over {
                return Ok(0);
            }
            let seen = wait_if_it_may(locked, me, file, row.read_wait())?;
            return Err(Stop::NotYet(seen));
        }
        let count = there.min(bytes).min(STAGE_BYTES);
        let stage = me.area().stage();
        let (first, rest) = parts(pipe, row.tail().get(), count);
        stage.take(first);
        stage.part(first.len(), rest.len()).take(rest);
        keep(locked, me, file, step);
        locked.add(row.tail(), count as i32);
        let room = row.bytes().get() - there;
        let need = row.need().get();
        // Only when it was too little before. Whoever watches for changes hears of each one once.
        if need != 0 && room < need && room + count >= need {
            locked.set(row.need(), 0);
            wake_waiters(locked, row.write_wait());
        }
        Ok(count)
    })
}

/// The first `bytes` of the stage go into the pipe, or as many as there is room for. `WHOLE` says that it has to be all or none.
#[unsafe(no_mangle)]
pub extern "C" fn write(caller: u32, fd: i32, bytes: u32, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    let bytes = bytes.min(STAGE_BYTES);
    write_from_stage(&mut outside, caller, me, fd, bytes, Step(how)).into()
}
/// Looks which kind of file it is. The write itself looks once more, with the lock.
#[inline(always)]
fn write_from_stage(
    outside: &mut Outside,
    caller: u32,
    me: Caller,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    if opened(me, fd, step)?.row().kind().is(FileKind::Event) {
        events::write(outside, caller, fd, bytes, step).unpack()
    } else {
        write_to_pipe(outside, me, fd, bytes, step)
    }
}
#[inline(always)]
fn write_to_pipe(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    lock::with(outside, me.worker, |locked| {
        let file = opened(me, fd, step)?;
        let flags = file.row().flags().get();
        let pipe = end_of(file.row(), FileKind::PipeWrite, flags.may_write())?;
        let row = pipe.row();
        if row.readers().is(0) {
            return Err(Errno::EPIPE.into());
        }
        let there = held(row);
        if bytes > row.bytes().get() - there {
            grow(locked, pipe);
        }
        let room = row.bytes().get() - there;
        let least = if step.is_whole() { bytes } else { 1 };
        if room < least {
            let seen = wait_if_it_may(locked, me, file, row.write_wait())?;
            ask_for_room(locked, row, bytes.min(PIPE_BUF));
            return Err(Stop::NotYet(seen));
        }
        let count = room.min(bytes);
        let stage = me.area().stage();
        let (first, rest) = parts(pipe, row.head().get(), count);
        first.take(stage.part(0, first.len()));
        rest.take(stage.part(first.len(), rest.len()));
        keep(locked, me, file, step);
        locked.add(row.head(), count as i32);
        wake_waiters(locked, row.read_wait());
        Ok(count)
    })
}
/// Readers wake the writers once there is so much room.
#[inline(always)]
fn ask_for_room(locked: Locked, row: &Pipe, least: u32) {
    let need = row.need().get();
    if need == 0 || least < need {
        locked.set(row.need(), least);
    }
}

// Room

/// Give a pipe a block in place of its small ring, if it has none and there is one.
#[inline(never)]
fn grow(me: Locked, pipe: PipeId) {
    let row = pipe.row();
    if !row.block().is(None) || !has_spare_block(me) {
        return;
    }
    let Some(block) = allocate(me, pipe.into(), BlockId::count() - kept_rows::BLOCKS as u32) else {
        return;
    };
    // Its bytes keep their places in the stream, which may go around the end of the small ring.
    let head = row.head().get();
    let mut position = row.tail().get();
    while position != head {
        let in_small = position & (SMALL_BYTES - 1);
        let count = head.wrapping_sub(position).min(SMALL_BYTES - in_small);
        let to = block.bytes().part(position & (BlockId::BYTES - 1), count);
        to.take(pipe.small_ring().part(in_small, count));
        position = position.wrapping_add(count);
    }
    me.set(row.block(), Some(block));
    me.set(row.bytes(), BlockId::BYTES);
    // Whoever waited for room has it now.
    if !row.need().is(0) {
        wake_waiters(me, row.write_wait());
    }
    me.set(row.need(), 0);
}
/// Whether somebody who can do without may have a block.
fn has_spare_block(me: Locked) -> bool {
    global::blocks().get() + (kernel::KEPT_BLOCKS as u32) < BlockId::count() || take_back(me)
}
/// One of the first `count` blocks.
fn allocate(me: Locked, owner: BlockOwner, count: u32) -> Option<BlockId> {
    let first = free_block(me.quiet(), count);
    let block = first.or_else(|| {
        if take_back(me) {
            free_block(me.quiet(), count)
        } else {
            None
        }
    })?;
    me.set(block.owner(), Some(owner));
    me.add(global::blocks(), 1);
    Some(block)
}
fn free_block(_: Quiet, count: u32) -> Option<BlockId> {
    BlockId::first(count).find(|block| block.owner().is(None))
}
fn free(me: Locked, block: BlockId) {
    me.set(block.owner(), None);
    me.add(global::blocks(), -1);
}
/// Free the blocks of pipes with nothing in them. Nothing is lost when this is undone.
fn take_back(me: Locked) -> bool {
    let mut found = false;
    for row in PipeId::first(PipeId::count()).map(PipeId::row) {
        let Some(block) = row
            .block()
            .get()
            .filter(|_| row.is_used().get() && held(row) == 0)
        else {
            continue;
        };
        free(me, block);
        me.set(row.block(), None);
        me.set(row.bytes(), SMALL_BYTES);
        found = true;
    }
    found
}

// Making and closing

/// The reading descriptor, and the writing one above it.
#[unsafe(no_mangle)]
pub extern "C" fn pipe(caller: u32, flags: i32) -> Answer {
    const CLOSES_WITH_EXEC: i32 = 1;
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        make(locked, me, flags & CLOSES_WITH_EXEC != 0)
    })
    .into()
}
/// The descriptors of a new pipe.
struct Ends {
    reads: Fd,
    writes: Fd,
}
impl Small for Ends {
    #[inline(always)]
    fn small(self) -> u32 {
        self.reads.index() | self.writes.index() << 16
    }
}
#[inline(always)]
fn make(me: Locked, caller: Caller, closes_with_exec: bool) -> Result<Ends, Refusal> {
    let new = free_pipe(me.quiet(), caller).ok_or(Errno::ENFILE)?;
    let pipe = new.id();
    new.clear(me.quiet());
    me.fill(new.field(Pipe::block), None);
    me.fill(new.field(Pipe::bytes), SMALL_BYTES);
    me.fill(new.field(Pipe::readers), 1);
    me.fill(new.field(Pipe::writers), 1);
    me.set(pipe.row().is_used(), true);
    me.fill(
        global::pipe_hint(),
        PipeId::at((pipe.index() + 1) % PipeId::count()),
    );
    let reads = new_file(me, caller, FileKind::PipeRead, pipe, access::READ)?;
    let writes = new_file(me, caller, FileKind::PipeWrite, pipe, access::WRITE)?;
    Ok(Ends {
        reads: bind(me, caller, reads, closes_with_exec)?,
        writes: bind(me, caller, writes, closes_with_exec)?,
    })
}
/// The last ones are for the page.
#[inline(always)]
fn free_pipe(quiet: Quiet, me: Caller) -> Option<Fresh<PipeId>> {
    let kept = if me.process.is_page().get() {
        0
    } else {
        kept_rows::PIPES as u32
    };
    let count = PipeId::count() - kept;
    let hint = global::pipe_hint().get().index();
    (0..count)
        .map(|index| PipeId::at((hint + index) % count))
        .find_map(|pipe| Fresh::of(quiet, pipe))
}
#[inline(always)]
fn new_file(
    me: Locked,
    caller: Caller,
    end: FileKind,
    pipe: PipeId,
    access: i32,
) -> Result<FileId, Errno> {
    let new = free_file(me.quiet(), caller).ok_or(Errno::ENFILE)?;
    let file = new.id();
    me.fill(new.field(File::refs), 0);
    me.fill(new.field(File::flags), FileFlags::new(0, access, false));
    me.fill(new.field(File::pipe), pipe);
    me.fill(new.field(File::aux), 0);
    me.fill(new.field(File::mark), 0);
    me.set(file.row().kind(), end);
    me.fill(global::file_hint(), file.next());
    Ok(file)
}
/// The first free descriptor gets this open file.
#[inline(always)]
fn bind(me: Locked, caller: Caller, file: FileId, closes_with_exec: bool) -> Result<Fd, Errno> {
    let fd = free_descriptor(me.quiet(), caller, 0).ok_or(Errno::EMFILE)?;
    let high = caller.process.fd_high();
    if fd.index() >= high.get() {
        me.set(high, fd.index() + 1);
    }
    me.set(
        caller.place(fd),
        Some(Descriptor::new(file, closes_with_exec)),
    );
    me.add(file.row().refs(), 1);
    Ok(fd)
}

/// Which end of a pipe.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum End {
    Read,
    Write,
}
pub fn close_end(me: Locked, pipe: PipeId, end: End) {
    let row = pipe.row();
    let (left, others) = match end {
        End::Read => (row.readers(), row.write_wait()),
        End::Write => (row.writers(), row.read_wait()),
    };
    me.add(left, -1);
    if !left.is(0) {
        return;
    }
    wake_waiters(me, others);
    if !row.readers().is(0) || !row.writers().is(0) {
        return;
    }
    if let Some(block) = row.block().get() {
        free(me, block);
    }
    me.set(row.is_used(), false);
    me.fill(global::pipe_hint(), pipe);
}
