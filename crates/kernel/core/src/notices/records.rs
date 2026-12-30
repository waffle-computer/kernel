//! What was told and not read yet. The records of each reader are in blocks, in the form in which it gets them.
use super::new_block;
use super::telling::{Called, is_path, length_of, put_path};
use crate::calls::{Caller, changed};
use crate::held::{Step, opened};
use crate::pipes::{free_block, has_spare_block};
use crate::waits::{MOST_BESIDE_WAKES, wait_if_it_may, wake_waiters};
use abi::Stop;
use abi::layout::{
    Errno, FileKind, InotifyState, feature, notice, notice_block, notices, watch_bit,
};
use ground::bytes::Bytes;
use ground::ids::{BlockId, FileWatchId, InotifyId, Node};
use ground::lock::{self, Locked, Outside};
use ground::packed::Packed;
use ground::tables::area::STAGE_BYTES;
use ground::tables::notices::Inotify;
use ground::word::Named;

/// Names are filled up with zeros to a multiple of this, with one at least.
const NAME_UNIT: u32 = notices::NAME_UNIT as u32;
/// A record without its name.
const HEAD: u32 = notice::WORDS;
/// The number of the watch in a record that is for all of them.
const NOBODY: i32 = -1;

// Leaving a record

/// What a change may write down after the last record: each reader can still lose something, and hear nothing of its watch on a file
/// that is gone, which leaves two lists and frees its row. The first number is for the last record itself, and the end of its watch.
/// What else the same change writes down isn't counted: open files that are renamed, pages of a removed file, sleepers on an `inotify`.
/// Each of these fits beside it. Thousands of such files with hundreds of threads in one change don't, and trap.
const MOST_AFTER: i32 = 64 + feature::MAX_INOTIFY * (1 + 7);
/// Whether so many have heard of this change that whoever comes now loses it. There is no end to how many can watch a file and all
/// that is above it, but there is to what one change can write down.
#[inline(always)]
pub fn is_full(me: Locked) -> bool {
    const { assert!(MOST_AFTER < MOST_BESIDE_WAKES) };
    me.written() >= (MOST_BESIDE_WAKES - MOST_AFTER) as u32
}
/// Leaves a record for the owner of a watch. `called` is what the change is about, somewhere below the directory that is watched,
/// and the record says how it is called from there. Without one it is about the watched file itself.
#[inline(never)]
pub fn note(me: Locked, watch: FileWatchId, what: i32, pair: i32, called: Option<Called>) {
    let watch = watch.row();
    let Some(inotify) = watch.owner().get() else {
        return;
    };
    let row = inotify.row();
    if row.has_lost().get() {
        return;
    }
    if is_full(me) {
        return lose(me, inotify);
    }
    // Only what is in the store is told of what changes below it.
    let called = match watch.node().get() {
        Some(Node::Stored(top)) => called.map(|called| (called, top)),
        Some(Node::Computed(_)) | None => None,
    };
    let length = match called {
        Some((called, top)) => length_of(me, called, top),
        None => Some(0),
    };
    let Some(length) = length else {
        return lose(me, inotify);
    };
    let name_bytes = if length == 0 {
        0
    } else {
        (length / NAME_UNIT + 1) * NAME_UNIT
    };
    let number = watch.number().get();
    let is_the_same = |record: &Bytes, name: &Bytes| {
        record.word(notice::NUMBER) == number as u32
            && record.word(notice::MASK) == what as u32
            && record.word(notice::NAME_BYTES) == name_bytes
            && called.is_none_or(|(called, top)| {
                name.byte(length) == 0 && is_path(me, called, top, name.part(0, length))
            })
    };
    // The same thing twice in a row is told once.
    if what & watch_bit::IGNORED == 0
        && let Some((record, name)) = newest(row, name_bytes)
        && is_the_same(record, name)
    {
        return;
    }
    let was_empty = row.first().is(None);
    let bytes = HEAD + name_bytes;
    let Some(block) = make_room(me, inotify, bytes) else {
        return lose(me, inotify);
    };
    // Nobody reads this before `write_at` says so.
    let from = row.write_at().get();
    let record = block.bytes().part(from, bytes);
    put_head(record, number, what, pair, name_bytes);
    if let Some((called, _)) = called {
        let name = record.part(HEAD, name_bytes);
        name.part(name_bytes - NAME_UNIT, NAME_UNIT).clear();
        put_path(me, called, name.part(0, length));
    }
    me.set(row.newest(), from);
    me.set(row.write_at(), from + bytes);
    wake(me, inotify, was_empty);
}
#[inline(always)]
fn put_head(record: &Bytes, number: i32, what: i32, pair: i32, name_bytes: u32) {
    record.put_word(notice::NUMBER, number as u32);
    record.put_word(notice::MASK, what as u32);
    record.put_word(notice::PAIR, pair as u32);
    record.put_word(notice::NAME_BYTES, name_bytes);
}
/// The last record, and as many bytes behind it, if there is room for so many.
#[inline(always)]
fn newest(row: &Inotify, name_bytes: u32) -> Option<(&'static Bytes, &'static Bytes)> {
    let from = row.newest().get();
    let block = row.last().get().filter(|_| from != 0)?.bytes();
    if from + HEAD + name_bytes > block.len() {
        return None;
    }
    Some((block.part(from, HEAD), block.part(from + HEAD, name_bytes)))
}
/// The block in which the next record goes.
#[inline(always)]
fn make_room(me: Locked, inotify: InotifyId, bytes: u32) -> Option<BlockId> {
    let row = inotify.row();
    let last = row.last().get();
    let write_at = row.write_at().get();
    if let Some(last) = last.filter(|_| write_at + bytes <= BlockId::BYTES) {
        return Some(last);
    }
    if row.blocks().get() == notices::MOST_BLOCKS as u32 || !has_spare_block(me) {
        return None;
    }
    let block = new_block(me, inotify.into())?;
    if let Some(last) = last {
        // Nobody looks at these two while it is the last one.
        let head = last.bytes();
        head.put_word(notice_block::NEXT, block.word() as u32);
        head.put_word(notice_block::END, write_at);
    } else {
        me.set(row.first(), Some(block));
        me.set(row.read_at(), notice_block::WORDS);
    }
    me.set(row.last(), Some(block));
    me.set(row.write_at(), notice_block::WORDS);
    me.add(row.blocks(), 1);
    Some(block)
}
#[inline(always)]
fn lose(me: Locked, inotify: InotifyId) {
    let was_empty = inotify.row().first().is(None);
    me.set(inotify.row().has_lost(), true);
    wake(me, inotify, was_empty);
}
#[inline(always)]
fn wake(me: Locked, inotify: InotifyId, was_empty: bool) {
    let row = inotify.row();
    if !row.state().is(InotifyState::Page) {
        wake_waiters(me, row.wait());
    } else if was_empty {
        me.wake_watcher(inotify);
    }
}

// Reading

/// What `poll` asks.
#[inline(always)]
pub fn can_read(inotify: InotifyId) -> bool {
    let row = inotify.row();
    !row.first().is(None) || row.has_lost().get()
}
/// How many bytes all records have that wait.
#[inline(always)]
pub fn unread(inotify: InotifyId) -> u32 {
    let row = inotify.row();
    let mut sum = if row.has_lost().get() { HEAD } else { 0 };
    let mut from = row.read_at().get();
    let mut next = row.first().get();
    while let Some(block) = next {
        sum += end_of(row, block) - from;
        from = notice_block::WORDS;
        next = block_after(row, block);
    }
    sum
}
/// Whole records onto the stage, as many as have room in `bytes`. The call waits while there are none.
#[inline(never)]
pub fn read(
    outside: &mut Outside,
    caller: u32,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Packed<Result<u32, Stop>> {
    let me = Caller::of(caller);
    let answer = lock::with(outside, me.worker, |locked| {
        let file = opened(me, fd, step)?;
        if !file.row().kind().is(FileKind::Inotify) {
            return Err(changed(locked.quiet(), file.row()).into());
        }
        let inotify = file.row().inotify().get();
        if can_read(inotify) {
            return Ok(take(locked, me.area().stage(), inotify.row(), bytes)?);
        }
        if step.is_later() {
            return Ok(0);
        }
        let seen = wait_if_it_may(locked, me, file, inotify.row().wait())?;
        Err(Stop::NotYet(seen))
    });
    Packed::new(answer)
}
#[inline(always)]
fn take(me: Locked, stage: &Bytes, row: &'static Inotify, bytes: u32) -> Result<u32, Errno> {
    let room = bytes.min(STAGE_BYTES);
    let or_too_small = |done: u32| {
        if done > 0 {
            Ok(done)
        } else {
            Err(Errno::EINVAL)
        }
    };
    let mut done = 0;
    while let Some(block) = row.first().get() {
        let from = row.read_at().get();
        let end = end_of(row, block);
        let to = last_end(block, from, end, room - done);
        let records = block.bytes().part(from, to - from);
        stage.part(done, to - from).take(records);
        done += to - from;
        if to < end {
            if to > from {
                me.set(row.read_at(), to);
            }
            return or_too_small(done);
        }
        leave_block(me, row, block);
    }
    if !row.has_lost().get() {
        return Ok(done);
    }
    if room - done < HEAD {
        return or_too_small(done);
    }
    put_head(stage.part(done, HEAD), NOBODY, watch_bit::OVERFLOW, 0, 0);
    me.set(row.has_lost(), false);
    Ok(done + HEAD)
}
/// Where the records of a block end.
#[inline(always)]
fn end_of(row: &Inotify, block: BlockId) -> u32 {
    if row.last().is(Some(block)) {
        row.write_at().get()
    } else {
        block.bytes().word(notice_block::END)
    }
}
/// Where the last record ends that is within `room` bytes from `from`.
#[inline(always)]
fn last_end(block: BlockId, from: u32, end: u32, room: u32) -> u32 {
    if end - from <= room {
        return end;
    }
    let mut to = from;
    loop {
        let next = to + HEAD + block.bytes().word(to + notice::NAME_BYTES);
        if next - from > room {
            return to;
        }
        to = next;
    }
}
/// All of its records are read.
#[inline(always)]
fn leave_block(me: Locked, row: &Inotify, block: BlockId) {
    let next = block_after(row, block);
    free_block(me, block);
    me.set(row.first(), next);
    me.set(row.read_at(), notice_block::WORDS);
    me.add(row.blocks(), -1);
    if next.is_none() {
        me.set(row.last(), None);
        me.set(row.newest(), 0);
    }
}
#[inline(always)]
fn block_after(row: &Inotify, block: BlockId) -> Option<BlockId> {
    if row.last().is(Some(block)) {
        None
    } else {
        BlockId::from_word(block.bytes().word(notice_block::NEXT) as i32)
    }
}
/// Nobody will read them.
#[inline(always)]
pub fn free_all(me: Locked, row: &Inotify) {
    let mut next = row.first().get();
    while let Some(block) = next {
        next = block_after(row, block);
        free_block(me, block);
    }
}
