//! Pipes: `pipe`, `read` and `write`, and closing an end. Bytes go over the Worker's stage: `write` finds them there, and `read`
//! leaves them there. They get from there into the ring and back while the lock is taken, in one step with the count that says
//! so. So nobody reads a byte that is announced and not there yet, and a write of up to `PIPE_BUF` goes in whole or not at all.
//!
//! Only a long read has them from the ring itself, see `show`, and a long write into an empty pipe brings a block, see `lent.rs`.
use crate::calls::{Caller, begin, changed};
use crate::fifos;
use crate::files::{bind, new_file, note_maker};
use crate::held::{Step, keep, opened};
use crate::memories::has_memory_alone;
use crate::waits::{
    MOST_BESIDE_WAKES, Told, tell_watchers, wait_if_it_may, wake_also, wake_for, wake_waiters,
};
use abi::layout::{
    Errno, FileKind, FileType, InputDemand, access, kept_rows, kernel, pipe_ends, shown,
};
use abi::questions::Ready;
use abi::{Answer, Refusal, Small, Stop};
use ground::Cut;
use ground::bytes::Bytes;
use ground::free::Fresh;
use ground::host;
use ground::ids::{BlockId, Fd, FileId, Owner, PipeId, Slot};
use ground::lock::{self, Locked, Outside, Quiet};
use ground::tables::area::{Loaded, STAGE_BYTES};
use ground::tables::files::{BlockOwner, File, FileFlags, Pipe, WaitList};
use ground::tables::global;
use ground::tables::processes::Process;
use ground::tables::store::Mode;
use ground::undo::Notes;

pub const PIPE_BUF: u32 = kernel::PIPE_BUF as u32;
const SMALL_BYTES: u32 = kernel::SMALL_PIPE_BYTES as u32;
// A write may give back the blocks of all empty pipes, which writes down five words for each. With what it changes itself that
// has to fit beside the wakes.
const _: () = assert!(MOST_BESIDE_WAKES >= 5 * kernel::MOST_PIPES + 1024);
const _: () = assert!(STAGE_BYTES >= PIPE_BUF);

/// How many bytes are in it.
#[inline(always)]
pub fn held(row: &Pipe) -> u32 {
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

/// Even a reader that never joins a wait list can ask the page to open a deferred source.
fn ask_for_input(locked: Locked, row: &Pipe) -> bool {
    let Some(slot) = row.source().get() else {
        return false;
    };
    locked.set(row.source(), None);
    locked.wake(slot);
    true
}

/// The page holds the writing end. A reader may have asked and then closed before the page woke.
#[unsafe(no_mangle)]
pub extern "C" fn input_demand(caller: u32, fd: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |_| {
        let Ok(file) = me.file(fd) else {
            return Ok::<_, Refusal>(InputDemand::Gone);
        };
        if !file.kind().is(FileKind::PipeWrite) {
            return Ok(InputDemand::Gone);
        }
        let row = file.pipe().get().row();
        if row.readers().is(0) {
            return Ok(InputDemand::Gone);
        }
        if row.source().is(None) {
            return Ok(InputDemand::Wanted);
        }
        Ok(InputDemand::Waiting)
    })
    .into()
}

/// What a reader can take now, for both readiness checks and FIONREAD.
pub fn readable(locked: Locked, pipe: PipeId) -> u32 {
    let row = pipe.row();
    let bytes = held(row);
    if bytes == 0 && !row.writers().is(0) {
        ask_for_input(locked, row);
    }
    bytes
}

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

/// The pipe behind an open file that is this end of one or a FIFO, open for this. Anything else is not for here.
#[inline(always)]
fn end_of(quiet: Quiet, row: &File, end: FileKind, is_open: bool) -> Result<PipeId, Refusal> {
    if !is_open {
        return Err(Errno::EBADF.into());
    }
    if row.kind().is(end) {
        return Ok(row.pipe().get());
    }
    if row.kind().is(FileKind::Fifo) {
        return Ok(fifos::pipe_behind(row));
    }
    if row.kind().is(FileKind::Folder) {
        return Err(Refusal::Outside);
    }
    // The descriptor changed before we took the lock.
    Err(changed(quiet, row))
}
#[inline(always)]
pub fn end_to_write(quiet: Quiet, row: &File) -> Result<PipeId, Refusal> {
    end_of(
        quiet,
        row,
        FileKind::PipeWrite,
        row.flags().get().may_write(),
    )
}
/// A part of the ring from a position of the stream on, and what goes around its end.
#[inline(always)]
pub fn parts(pipe: PipeId, position: u32, count: u32) -> (&'static Bytes, &'static Bytes) {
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
    lock::with_hot(outside, me.worker, |locked| {
        let file = opened(me, fd, step)?;
        let flags = file.row().flags().get();
        let pipe = end_of(
            locked.quiet(),
            file.row(),
            FileKind::PipeRead,
            flags.may_read(),
        )?;
        let row = pipe.row();
        let there = held(row);
        if there == 0 {
            let is_over = row.writers().is(0) || step.is_later();
            if is_over {
                return Ok(0);
            }
            // Even on EAGAIN the request stands. Nothing else has changed in this step.
            if ask_for_input(locked, row) {
                locked.savepoint();
            }
            let seen = wait_if_it_may(locked, me, file, row.read_wait())?;
            return Err(Stop::NotYet(seen));
        }
        keep(locked, me, file, step);
        Ok(take_out(locked, me, pipe, there, bytes, step))
    })
}
/// Up to `bytes` of the `there` bytes in a pipe go onto the stage, and out of the pipe. Or a step that copies them itself hears
/// where they are, if they are more than one step brings.
#[inline(always)]
pub fn take_out(
    me: Locked,
    caller: Caller,
    pipe: PipeId,
    there: u32,
    bytes: u32,
    step: Step,
) -> u32 {
    let row = pipe.row();
    let mut count = there.min(bytes);
    if count > STAGE_BYTES {
        if step.is_in_place() && may_be_shown(me.quiet(), caller) {
            return show(me, pipe, count);
        }
        count = STAGE_BYTES;
    }
    let stage = me.worker().area().stage();
    let (first, rest) = parts(pipe, row.tail().get(), count);
    stage.take(first);
    stage.part(first.len(), rest.len()).take(rest);
    move_on(me, row, there, count);
    count
}
/// So many of the `there` bytes in a pipe are out of it.
#[inline(always)]
fn move_on(me: Locked, row: &Pipe, there: u32, count: u32) {
    overtake(me, row);
    me.add_hot(row.tail(), count as i32);
    if count == there {
        emptied(me, row);
    }
    let room = row.bytes().get() - there;
    let need = wanted(row);
    // Only when it was too little before. Whoever watches for changes hears of each one once.
    if need != 0 && room < need && room + count >= need && !could_grow(row) {
        me.set(row.need(), 0);
        wake_for(me, row.write_wait(), Ready::WRITE);
    }
}
/// A small pipe that could get a block has had room all along, as [`has_room`] says, and nobody waits for that. This only looks.
#[inline(never)]
fn could_grow(row: &Pipe) -> bool {
    row.block().is(None) && (is_block_spare() || used_pipes().any(|other| spared(other).is_some()))
}
/// Somebody waits for so much room, or 0. A watch that has told of room asks for none before its `epoll` looks again, but others
/// that watch that `epoll` hear of each change.
#[inline(always)]
fn wanted(row: &Pipe) -> u32 {
    let need = row.need().get();
    if need == 0 && row.write_wait().watch.get().is_some() {
        return PIPE_BUF;
    }
    need
}
/// The last bytes of a pipe are out, so others may have its block from now on, see `take_back`.
#[inline(always)]
pub fn emptied(me: Locked, row: &Pipe) {
    if let Some(block) = row.block().get()
        && !is_block_spare()
    {
        tell_small_pipes(me, Some(block));
    }
}
/// The bytes of this pipe go out, or it has none and goes on at another place. Whoever is copying some hears of it in `finish_read`.
#[inline(always)]
fn overtake(me: Locked, row: &Pipe) {
    if !row.shown().is(None) {
        me.set(row.shown(), None);
    }
}
/// When somebody else empties the pipe while the caller copies, its room may go to others, and the copy has bytes of those. The caller
/// throws them away. So it is shown only to one that nobody watches meanwhile: the page, or a program that is alone in its memory.
#[inline(always)]
fn may_be_shown(quiet: Quiet, caller: Caller) -> bool {
    caller.worker == Owner::PAGE || has_memory_alone(quiet, caller)
}
/// Puts onto the stage where the next `count` bytes of a pipe are, as `layout::shown` says, and answers `count`. They stay in the
/// pipe until `finish_read`, so the caller copies them without the lock. Nobody writes there before that, because a writer only
/// takes room behind the bytes that nobody has read, and only an empty pipe loses its block.
///
/// The pipe remembers who looks, and forgets it when anybody takes bytes out. The place in the stream alone would not tell: it goes
/// around, and an empty pipe can move on by a whole ring with each step of a write. When a second one looks, the first counts as
/// overtaken.
#[inline(never)]
fn show(me: Locked, pipe: PipeId, count: u32) -> u32 {
    let row = pipe.row();
    me.set(row.shown(), Some(me.worker()));
    let tail = row.tail().get();
    let (first, rest) = parts(pipe, tail, count);
    let stage = me.worker().area().stage();
    stage.put_word(shown::TAIL, tail);
    stage.put_word(shown::FIRST, first.place());
    stage.put_word(shown::FIRST_BYTES, first.len());
    stage.put_word(shown::REST, rest.place());
    count
}
/// The caller has copied `count` bytes that a read has shown to it, from `tail` on, and they go out of the pipe. `how` is what that
/// read said about itself, so this is the same file. Answers 0 when somebody else has read from there meanwhile. What the caller
/// has can be anything then, and it may not use it.
#[unsafe(no_mangle)]
pub extern "C" fn finish_read(caller: u32, fd: i32, tail: u32, count: u32, how: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let file = opened(me, fd, Step(how))?;
        let Some(pipe) = pipe_to_read(locked.quiet(), file) else {
            return Ok(false);
        };
        let row = pipe.row();
        let there = held(row);
        // When this Worker has looked again since then, for another program, only the place says so.
        let is_untouched = row.shown().is(Some(me.worker)) && row.tail().is(tail);
        let is_theirs = is_untouched && count <= there;
        if is_theirs {
            move_on(locked, row, there, count);
        }
        Ok(is_theirs)
    })
    .into()
}
/// The pipe that a read of this file takes its bytes from.
#[inline(always)]
fn pipe_to_read(quiet: Quiet, file: FileId) -> Option<PipeId> {
    let row = file.row();
    if row.kind().is(FileKind::Socket) {
        return row.socket().get().row().incoming().get();
    }
    end_of(quiet, row, FileKind::PipeRead, row.flags().get().may_read()).ok()
}

/// The first `bytes` of the stage go into the pipe, or as many as there is room for. `WHOLE` says that it has to be all or none.
#[inline(always)]
pub fn write(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    lock::with_hot(outside, me.worker, |locked| {
        let file = opened(me, fd, step)?;
        let pipe = end_to_write(locked.quiet(), file.row())?;
        let row = pipe.row();
        if row.readers().is(0) {
            return Err(Errno::EPIPE.into());
        }
        if let Some(count) = put_in(locked, pipe, bytes, step.is_whole()) {
            keep(locked, me, file, step);
            return Ok(count);
        }
        let seen = wait_if_it_may(locked, me, file, row.write_wait())?;
        ask_for_room(locked, row, bytes.min(PIPE_BUF));
        Err(Stop::NotYet(seen))
    })
}
/// The first `bytes` of the stage go into a pipe, or as many as there is room for. Nothing when there is no room, or for all of
/// them when it has to be `whole`.
#[inline(always)]
pub fn put_in(me: Locked, pipe: PipeId, bytes: u32, whole: bool) -> Option<u32> {
    let (count, was_empty) = fits(me, pipe, bytes, whole)?;
    let row = pipe.row();
    if was_empty && count == STAGE_BYTES {
        start_over(me, row);
    }
    let stage = me.worker().area().stage();
    let (first, rest) = parts(pipe, row.head().get(), count);
    first.take(stage.part(0, first.len()));
    rest.take(stage.part(first.len(), rest.len()));
    me.add_hot(row.head(), count as i32);
    wake_for(me, row.read_wait(), Ready::READ);
    Some(count)
}
/// How many bytes fit after any growth, and whether the ring was empty before this write.
#[inline(always)]
pub fn fits(me: Locked, pipe: PipeId, bytes: u32, whole: bool) -> Option<(u32, bool)> {
    let row = pipe.row();
    let there = held(row);
    if bytes > row.bytes().get() - there {
        grow(me, pipe);
    }
    let room = row.bytes().get() - there;
    let least = if whole { bytes } else { 1 };
    if room < least {
        return None;
    }
    Some((room.min(bytes), there == 0))
}
/// A pipe with nothing in it goes on where its ring begins, for a write that is long. So all of that can be there in one piece, and
/// a long read copies it at once.
#[inline(never)]
pub fn start_over(me: Locked, row: &Pipe) {
    overtake(me, row);
    let last = row.bytes().get() - 1;
    let head = row.head().get();
    if head & last == 0 {
        return;
    }
    let start = head.wrapping_add(last) & !last;
    me.set(row.tail(), start);
    me.set(row.head(), start);
}
/// Readers wake the writers once there is so much room.
#[inline(always)]
pub fn ask_for_room(locked: Locked, row: &Pipe, least: u32) {
    let need = row.need().get();
    if need == 0 || least < need {
        locked.set(row.need(), least);
    }
}

// Room

/// Give a pipe a block in place of its small ring, if it has none and there is one.
#[inline(never)]
pub fn grow(me: Locked, pipe: PipeId) {
    let row = pipe.row();
    if !row.block().is(None) || !has_spare_block(me) {
        return;
    }
    let Some(block) = allocate(me, pipe.into(), 1, false) else {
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
    // Whoever waited for that has heard of it when there was a block again, see `tell_small_pipes`.
    me.set(row.bytes(), BlockId::BYTES);
}
/// Whether somebody who can do without may have a block.
pub fn has_spare_block(me: Locked) -> bool {
    is_block_spare() || take_back(me)
}
/// The same without those of empty pipes.
#[inline(always)]
fn is_block_spare() -> bool {
    global::blocks().get() + (kernel::KEPT_BLOCKS as u32) < BlockId::count()
}
/// A block for whoever may be refused one, because some have to be left.
pub fn new_block(me: Locked, owner: BlockOwner) -> Option<BlockId> {
    if !has_spare_block(me) {
        return None;
    }
    allocate(me, owner, 1, false)
}
/// So many blocks behind each other. Answers the first of them. The last blocks of all are for the page.
pub fn allocate(me: Locked, owner: BlockOwner, count: u32, is_for_page: bool) -> Option<BlockId> {
    let first = free_run(me.quiet(), count, is_for_page);
    let found = first.or_else(|| {
        if take_back(me) {
            free_run(me.quiet(), count, is_for_page)
        } else {
            None
        }
    })?;
    for more in 0..count {
        me.set(BlockId::at(found.index() + more).owner(), Some(owner));
    }
    me.add(global::blocks(), count as i32);
    Some(found)
}
fn free_run(_: Quiet, count: u32, is_for_page: bool) -> Option<BlockId> {
    let kept = if is_for_page {
        0
    } else {
        kept_rows::BLOCKS as u32
    };
    let mut run = 0;
    let last = BlockId::first(BlockId::count() - kept).find(|block| {
        run = if block.owner().is(None) { run + 1 } else { 0 };
        run == count
    })?;
    Some(BlockId::at(last.index() + 1 - count))
}
pub fn free_block(me: Locked, block: BlockId) {
    me.set(block.owner(), None);
    count_freed(me, 1);
}
/// So many blocks belong to nobody any more.
pub fn count_freed(me: Locked, count: u32) {
    let was_spare = is_block_spare();
    me.add(global::blocks(), -(count as i32));
    if !was_spare && is_block_spare() {
        tell_small_pipes(me, None);
    }
}
/// Somebody may have a block again, or the one of a pipe that is `new` among the empty ones. So each pipe without one could grow
/// now, see [`has_room`], and whoever waits for room in one looks again. They have heard of it already when another empty pipe has a
/// block.
#[inline(never)]
fn tell_small_pipes(me: Locked, new: Option<BlockId>) {
    let mut is_awaited = false;
    for row in used_pipes() {
        if spared(row).is_some_and(|block| Some(block) != new) {
            return;
        }
        is_awaited = is_awaited || awaits_block(row);
    }
    if !is_awaited {
        return;
    }
    let mut told = Told::NOBODY;
    for row in used_pipes().filter(|row| awaits_block(row)) {
        me.set(row.need(), 0);
        told = wake_also(me, row.write_wait(), Ready::WRITE, told);
    }
}
#[inline(always)]
fn used_pipes() -> impl Iterator<Item = &'static Pipe> {
    PipeId::first(PipeId::count())
        .map(PipeId::row)
        .filter(|row| row.is_used().get())
}
/// The block of a pipe with nothing in it, which it can do without.
#[inline(always)]
fn spared(row: &Pipe) -> Option<BlockId> {
    row.block().get().filter(|_| held(row) == 0)
}
/// Somebody waits for more room than there is without a block.
#[inline(always)]
fn awaits_block(row: &Pipe) -> bool {
    row.block().is(None) && row.bytes().get() - held(row) < wanted(row)
}
/// Free the blocks of pipes with nothing in them. Nothing is lost when this is undone.
fn take_back(me: Locked) -> bool {
    let mut found = false;
    for row in used_pipes() {
        let Some(block) = spared(row) else {
            continue;
        };
        overtake(me, row);
        // Whoever waits for one has heard of it when the pipe became empty.
        me.set(block.owner(), None);
        me.add(global::blocks(), -1);
        me.set(row.block(), None);
        me.set(row.bytes(), SMALL_BYTES);
        found = true;
    }
    found
}

// Making and closing

/// Pipes have no volume. Their changes must not advance the clock of the file store.
#[inline(always)]
pub fn pipe_time(ms: f64) -> i64 {
    const NS_PER_MS: i64 = 1_000_000;
    ms as i64 * NS_PER_MS
}
/// The reading descriptor, and the writing one above it.
#[unsafe(no_mangle)]
pub extern "C" fn pipe(caller: u32, flags: i32) -> Answer {
    const CLOSES_WITH_EXEC: i32 = 1;
    let (me, mut outside) = begin(caller);
    let ms = host::now(&outside);
    lock::with(&mut outside, me.worker, |locked| {
        make(locked, me, flags & CLOSES_WITH_EXEC != 0, ms, None)
    })
    .into()
}
/// So many pipes for the page, all or none. If a command took them one by one, many at once could each get a first one, and then
/// nobody would find the rest. Their descriptors close with `exec`. Each pipe has one word of the reply, as `pipe` answers it.
/// With deferred input the first pair carries stdin. Arm it before even the first poll can see it.
#[unsafe(no_mangle)]
pub extern "C" fn pipes(caller: u32, count: u32, deferred: bool) -> Loaded {
    let (me, mut outside) = begin(caller);
    let reply = me.area().reply();
    let ms = host::now(&outside);
    let made = lock::with(&mut outside, me.worker, |locked| {
        if count > reply.len() as u32 {
            return Err(Errno::EINVAL.into());
        }
        for at in 0..count {
            let source = (deferred && at == 0).then_some(me.slot);
            let ends = make(locked, me, true, ms, source)?;
            reply.at(at).put(ends.small() as i32);
        }
        Ok::<_, Refusal>(())
    });
    made.map(|()| reply).into()
}
/// Two new descriptors: those of a pipe, or of a pair of sockets.
pub struct Ends {
    pub reads: Fd,
    pub writes: Fd,
}
impl Small for Ends {
    #[inline(always)]
    fn small(self) -> u32 {
        self.reads.index() | self.writes.index() << pipe_ends::WRITES_SHIFT
    }
}
#[inline(always)]
fn make(
    me: Locked,
    caller: Caller,
    closes_with_exec: bool,
    ms: f64,
    source: Option<Slot>,
) -> Result<Ends, Refusal> {
    const PRIVATE: u32 = 0o600;
    let new = free_pipe(me.quiet(), kept_from(caller.process)).ok_or(Errno::ENFILE)?;
    let pipe = new.id();
    start(&mut me.notes(), new, 1, 1);
    if source.is_some() {
        me.fill(new.field(Pipe::source), source);
    }
    // As on Linux, ordinary transfers on an anonymous pipe leave these times alone.
    let now = pipe_time(ms);
    me.fill(new.field(Pipe::mode), Mode::new(FileType::Fifo, PRIVATE));
    me.fill(new.field(Pipe::accessed), now);
    me.fill(new.field(Pipe::modified), now);
    me.fill(new.field(Pipe::changed), now);
    let new = |end, access| {
        let flags = FileFlags::new(0, access, false);
        new_end(me, caller, end, pipe, flags, |new| {
            note_maker(me, caller, new)
        })
    };
    let reads = new(FileKind::PipeRead, access::READ)?;
    let writes = new(FileKind::PipeWrite, access::WRITE)?;
    Ok(Ends {
        reads: bind(me, caller, reads, closes_with_exec)?,
        writes: bind(me, caller, writes, closes_with_exec)?,
    })
}
/// A pipe with so many readers and as many writers, and `kept` stay for others. Whoever asked for it closes each with `close_end`.
#[inline(never)]
pub fn new_pipe_apart(me: Locked, kept: u32, of_each: u32) -> Option<PipeId> {
    let new = free_pipe(me.quiet(), kept)?;
    let pipe = new.id();
    start(&mut me.notes(), new, of_each, of_each);
    Some(pipe)
}
/// A pipe for a socket. The last ones are for what the page asks for.
#[inline(always)]
pub fn new_pipe_within(me: Locked) -> Option<PipeId> {
    new_pipe_apart(me, kept_rows::PIPES as u32, 1)
}
/// A new pipe with nothing in it, which so many open files have an end of.
#[inline(always)]
fn start(notes: &mut Notes, new: Fresh<PipeId>, readers: u32, writers: u32) {
    let pipe = new.id();
    new.clear(notes.quiet());
    let is_used = notes.note(pipe.row().is_used());
    let marked = notes.mark();
    marked.fill(new.field(Pipe::block), None);
    marked.fill(new.field(Pipe::bytes), SMALL_BYTES);
    marked.fill(new.field(Pipe::readers), readers);
    marked.fill(new.field(Pipe::writers), writers);
    marked.put(is_used, true);
    marked.fill(global::pipe_hint(), after(pipe));
}
/// The next one, and behind the last one the first. Without `%`, whose panic would be data of the module.
#[inline(always)]
fn after(pipe: PipeId) -> PipeId {
    let next = pipe.index() + 1;
    PipeId::at(if next < PipeId::count() { next } else { 0 })
}
/// So many stay for the page when this process wants one.
#[inline(always)]
pub fn kept_from(process: &Process) -> u32 {
    if process.is_page().get() {
        0
    } else {
        kept_rows::PIPES as u32
    }
}
/// All but the last `kept` can be had.
///
/// An `epoll` may still watch a socket for room in a pipe that both of its sides have left. The pipe isn't free until that watch is
/// gone, or the watch would later take those with it that have come to the same list for another pipe.
#[inline(always)]
fn free_pipe(quiet: Quiet, kept: u32) -> Option<Fresh<PipeId>> {
    let count = PipeId::count() - kept;
    let hint = global::pipe_hint().get().index();
    let is_unwatched = |pipe: PipeId| pipe.row().write_wait().watch.get().is_none();
    (0..count)
        .filter_map(|index| (hint + index).checked_rem(count))
        .map(PipeId::at)
        .find_map(|pipe| Fresh::of(quiet, pipe).filter(|_| is_unwatched(pipe)))
}
/// `note_owner` puts in whose the pipe is.
#[inline(always)]
fn new_end(
    me: Locked,
    caller: Caller,
    end: FileKind,
    pipe: PipeId,
    flags: FileFlags,
    note_owner: impl FnOnce(Fresh<FileId>),
) -> Result<FileId, Errno> {
    new_file(me, caller, end, flags, |new| {
        me.fill(new.field(File::pipe), pipe);
        note_owner(new);
    })
}
/// One more open file for the pipe that `open` is an end of. It is still the pipe of whoever has made it.
#[inline(always)]
pub fn open_end(
    me: Locked,
    caller: Caller,
    open: &File,
    flags: FileFlags,
    closes_with_exec: bool,
) -> Result<Fd, Errno> {
    let pipe = open.pipe().get();
    let (kind, end) = match (flags.may_read(), flags.may_write()) {
        (true, false) => (FileKind::PipeRead, End::Read),
        (false, true) => (FileKind::PipeWrite, End::Write),
        // Linux has open files that are both ends. Here only those of a FIFO are.
        (true, true) => return Err(Errno::EACCES),
        (false, false) => return Err(Errno::EINVAL),
    };
    let new = new_end(me, caller, kind, pipe, flags, |new| {
        me.fill(new.field(File::uid), open.uid().get());
        me.fill(new.field(File::gid), open.gid().get());
    })?;
    match end {
        End::Read => me.add(pipe.row().readers(), 1),
        End::Write => add_writer(me, pipe),
    }
    bind(me, caller, new, closes_with_exec)
}

/// Which end of a pipe.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum End {
    Read,
    Write,
}
/// One more has it open for writing. As on Linux, an edge watch of the other end hears once more of what is still in there when there
/// was no writer any more.
#[inline(always)]
pub fn add_writer(me: Locked, pipe: PipeId) {
    let row = pipe.row();
    if row.writers().is(0) {
        tell_watchers(me, row.read_wait());
    }
    me.add(row.writers(), 1);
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
        free_block(me, block);
    }
    me.set(row.is_used(), false);
    me.fill(global::pipe_hint(), pipe);
}
