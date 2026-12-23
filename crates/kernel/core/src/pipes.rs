//! Pipes: `pipe`, `read` and `write`, and closing an end. Bytes go over the Worker's stage: `write` finds them there, and `read`
//! leaves them there. They get from there into the ring and back while the lock is taken, in one step with the count that says
//! so. So nobody reads a byte that is announced and not there yet, and a write of up to `PIPE_BUF` goes in whole or not at all.
use crate::calls::{Caller, FD_BYTES, is_called};
use crate::files::{FILE_HINT, fd_limit, free_row};
use crate::held::{Opened, has_leftover, opened};
use abi::layout::{
    access, area, fd_flag, file, file_kind, global, kept_rows, kernel, kernel_errno as errno, pipe,
    proc, step, store,
};
use abi::{Answer, Reply};
use ground::at;
use ground::lock::{Held, Locked};
use ground::rows::*;
use ground::table::*;

const NONE: i32 = kernel::NONE;
const WORD: u32 = 4;
/// Block tags: 0 is free, then one per process, one per pipe.
const PIPE_TAG: i32 = kernel::MOST_PROCS + 1;
/// Lasting watches on a list, whose owner is JavaScript.
const WATCHED: u32 = kernel::MASK_WORDS as u32 * WORD;
const _: () = assert!(store::UNDO_PAIRS > 4 * kernel::MOST_PIPES);
const _: () = assert!(area::STAGE_BYTES >= kernel::PIPE_BUF as u32);

#[inline(always)]
fn held(row: At) -> i32 {
    get(row + pipe::HEAD).wrapping_sub(get(row + pipe::TAIL))
}
/// Where the bytes of a pipe begin.
#[inline(always)]
fn ring(number: i32) -> At {
    let block = get(pipe_row(number) + pipe::BLOCK);
    if block == NONE {
        small_ring(number)
    } else {
        block_at(block)
    }
}
#[inline(always)]
fn small_ring(number: i32) -> At {
    at::rings()
        + (number as u32 & (kernel::MOST_PIPES as u32 - 1)) * kernel::SMALL_PIPE_BYTES as u32
}
/// Whether something outside this module wants to hear of a list.
#[inline(always)]
fn is_watched(row: At) -> bool {
    get(row + pipe::READ_WAIT + WATCHED) != 0 || get(row + pipe::WRITE_WAIT + WATCHED) != 0
}

// Who waits

pub fn wake_waiters(me: Locked, list: At) {
    for part in 0..at::mask_words() {
        let mut mask = get(list + part * WORD);
        if mask == 0 {
            continue;
        }
        me.set(list + part * WORD, 0);
        while mask != 0 {
            me.wake((part * 32 + mask.trailing_zeros()) as i32);
            mask &= mask - 1;
        }
    }
}
/// Puts the caller on a list, and answers its wake word as it is now. Whoever wakes it from here on changes that.
#[inline(always)]
pub fn wait_on(me: Locked, slot: i32, list: At) -> u32 {
    let word = list + (slot as u32 >> 5) * WORD;
    me.set(word, get(word) | 1 << (slot & 31));
    load(process_row(slot) + proc::WAKE) as u32
}
/// Another thread may close the descriptor while this one waits. TypeScript holds the open file for that.
#[inline(always)]
pub fn may_wait(me: Caller) -> bool {
    !me.has_threads() && me.thread == me.process
}

// Reading and writing

/// The pipe behind an open file that is this end of one, open for this. Anything else is not for here.
#[inline(always)]
fn end_of(open: Opened, kind: i32, access: i32) -> Option<i32> {
    let is_end = get(open.row + file::KIND) == kind
        && open.flags & kernel::FILE_PATH_ONLY == 0
        && open.flags >> kernel::FILE_ACCESS & access != 0;
    let number = get(open.row + file::OBJECT);
    if is_end && !is_watched(pipe_row(number)) {
        Some(number)
    } else {
        None
    }
}
#[inline(always)]
fn is_nonblocking(open: Opened) -> bool {
    open.flags & fd_flag::NONBLOCK != 0
}
/// `count` bytes at `position` of the stream, from the ring to `stage` or the other way.
#[inline(always)]
fn carry_ring(number: i32, position: i32, count: u32, stage: At, is_out: bool) {
    let from = position as u32 & (get(pipe_row(number) + pipe::BYTES) as u32 - 1);
    let first = count.min(get(pipe_row(number) + pipe::BYTES) as u32 - from);
    let ring = ring(number);
    if is_out {
        carry(ring + from, stage, first);
        carry(ring, stage + first, count - first);
    } else {
        carry(stage, ring + from, first);
        carry(stage + first, ring, count - first);
    }
}

/// Up to `bytes` onto the stage. They are out of the pipe then, and belong to the caller. A call that has some already does not
/// wait for more.
#[inline(always)]
pub fn read(me: Caller, fd: i32, bytes: u32, how: u32) -> Reply {
    let Some(held) = Held::take(me.worker) else {
        return Reply::only(Answer::BUSY);
    };
    let reply = read_locked(held.changes(), me, fd, bytes, how);
    held.finish();
    reply
}
#[inline(always)]
fn read_locked(locked: Locked, me: Caller, fd: i32, bytes: u32, how: u32) -> Reply {
    let open = opened(me, fd, how);
    let Some(number) = end_of(open, file_kind::PIPE_READ, access::READ)
        .filter(|_| !is_called(me) && !has_leftover(me, how))
    else {
        return Reply::only(Answer::NOT_HERE);
    };
    let row = pipe_row(number);
    let there = held(row) as u32;
    if there == 0 {
        let is_over = get(row + pipe::WRITERS) == 0 || how & step::LATER != 0;
        return if is_over {
            Reply::count(0)
        } else {
            wait_or_not(locked, me, open, row + pipe::READ_WAIT)
        };
    }
    let count = there.min(bytes).min(area::STAGE_BYTES);
    carry_ring(
        number,
        get(row + pipe::TAIL),
        count,
        me.area().stage(),
        true,
    );
    open.keep(locked, me, how);
    locked.add(row + pipe::TAIL, count as i32);
    let room = get(row + pipe::BYTES) - there as i32;
    let need = get(row + pipe::NEED);
    // Only when it was too little before. Whoever watches for changes hears of each one once.
    if need != 0 && room < need && room + count as i32 >= need {
        locked.set(row + pipe::NEED, 0);
        wake_waiters(locked, row + pipe::WRITE_WAIT);
    }
    Reply::count(count)
}
#[inline(always)]
fn wait_or_not(locked: Locked, me: Caller, open: Opened, list: At) -> Reply {
    if is_nonblocking(open) {
        return Reply::error(errno::AGAIN);
    }
    if !may_wait(me) {
        return Reply::only(Answer::NOT_HERE);
    }
    Reply::with(Answer::NOT_YET, wait_on(locked, me.slot, list))
}

/// The first `bytes` of the stage go into the pipe, or as many as there is room for. `WHOLE` says that it has to be all or none.
#[unsafe(no_mangle)]
pub extern "C" fn write(caller: u32, fd: i32, bytes: u32, how: u32) -> Reply {
    let me = Caller::of(caller);
    let Some(held) = Held::take(me.worker) else {
        return Reply::only(Answer::BUSY);
    };
    let reply = write_locked(held.changes(), me, fd, bytes.min(area::STAGE_BYTES), how);
    held.finish();
    reply
}
#[inline(always)]
fn write_locked(locked: Locked, me: Caller, fd: i32, bytes: u32, how: u32) -> Reply {
    let open = opened(me, fd, how);
    let Some(number) = end_of(open, file_kind::PIPE_WRITE, access::WRITE)
        .filter(|_| !is_called(me) && !has_leftover(me, how))
    else {
        return Reply::only(Answer::NOT_HERE);
    };
    let row = pipe_row(number);
    if get(row + pipe::READERS) == 0 {
        return Reply::error(errno::PIPE);
    }
    let there = held(row);
    if bytes as i32 > get(row + pipe::BYTES) - there {
        grow(locked, number);
    }
    let room = (get(row + pipe::BYTES) - there) as u32;
    let least = if how & step::WHOLE != 0 { bytes } else { 1 };
    if room < least {
        let reply = wait_or_not(locked, me, open, row + pipe::WRITE_WAIT);
        if reply.answer() == Answer::NOT_YET {
            ask_for_room(locked, row, bytes.min(kernel::PIPE_BUF as u32) as i32);
        }
        return reply;
    }
    let count = room.min(bytes);
    carry_ring(
        number,
        get(row + pipe::HEAD),
        count,
        me.area().stage(),
        false,
    );
    open.keep(locked, me, how);
    locked.add(row + pipe::HEAD, count as i32);
    wake_waiters(locked, row + pipe::READ_WAIT);
    Reply::count(count)
}
/// Readers wake the writers once there is so much room.
#[inline(always)]
fn ask_for_room(locked: Locked, row: At, least: i32) {
    let need = get(row + pipe::NEED);
    if need == 0 || least < need {
        locked.set(row + pipe::NEED, least);
    }
}

// Room

/// Give a pipe a block in place of its small ring, if it has none and there is one.
#[inline(never)]
fn grow(me: Locked, number: i32) {
    let row = pipe_row(number);
    if get(row + pipe::BLOCK) != NONE || !has_spare_block(me) {
        return;
    }
    let block = allocate(
        me,
        PIPE_TAG + number,
        at::blocks() as i32 - kept_rows::BLOCKS,
    );
    if block == NONE {
        return;
    }
    let (from, to) = (small_ring(number), block_at(block));
    // Its bytes keep their places in the stream, which may go around the end of the small ring.
    let head = get(row + pipe::HEAD);
    let mut position = get(row + pipe::TAIL);
    while position != head {
        let in_small = position & (kernel::SMALL_PIPE_BYTES - 1);
        let count = head
            .wrapping_sub(position)
            .min(kernel::SMALL_PIPE_BYTES - in_small);
        carry(
            from + in_small as u32,
            to + (position & (kernel::BLOCK_BYTES - 1)) as u32,
            count as u32,
        );
        position = position.wrapping_add(count);
    }
    me.set(row + pipe::BLOCK, block);
    me.set(row + pipe::BYTES, kernel::BLOCK_BYTES);
    // Whoever waited for room has it now.
    if get(row + pipe::NEED) != 0 {
        wake_waiters(me, row + pipe::WRITE_WAIT);
    }
    me.set(row + pipe::NEED, 0);
}
/// Whether somebody who can do without may have a block.
fn has_spare_block(me: Locked) -> bool {
    get(global::BLOCKS) < at::blocks() as i32 - kernel::KEPT_BLOCKS || take_back(me)
}
/// One block below `end`, or `NONE`.
fn allocate(me: Locked, tag: i32, end: i32) -> i32 {
    let first = free_block(end);
    let block = if first == NONE && take_back(me) {
        free_block(end)
    } else {
        first
    };
    if block != NONE {
        me.set(block_row(block), tag);
        me.add(global::BLOCKS, 1);
    }
    block
}
fn free_block(end: i32) -> i32 {
    (0..end)
        .find(|&block| get(block_row(block)) == 0)
        .unwrap_or(NONE)
}
fn free(me: Locked, block: i32) {
    me.set(block_row(block), 0);
    me.add(global::BLOCKS, -1);
}
/// Free the blocks of pipes with nothing in them. Nothing is lost when this is undone.
fn take_back(me: Locked) -> bool {
    let mut found = false;
    for number in 0..at::pipes() as i32 {
        let row = pipe_row(number);
        if get(row + pipe::STATE) == 0 || get(row + pipe::BLOCK) == NONE || held(row) > 0 {
            continue;
        }
        free(me, get(row + pipe::BLOCK));
        me.set(row + pipe::BLOCK, NONE);
        me.set(row + pipe::BYTES, kernel::SMALL_PIPE_BYTES);
        found = true;
    }
    found
}

// Making and closing

const CLOSES_WITH_EXEC: i32 = 1;
/// The reading descriptor, and the writing one above it, or a negative answer.
#[unsafe(no_mangle)]
pub extern "C" fn pipe(caller: u32, flags: i32) -> Answer {
    let me = Caller::of(caller);
    let Some(held) = Held::take(me.worker) else {
        return Answer::BUSY;
    };
    let answer = make(
        held.changes(),
        me,
        if flags & CLOSES_WITH_EXEC != 0 {
            kernel::FD_CLOEXEC
        } else {
            0
        },
    );
    if answer < 0 {
        held.give_up();
    } else {
        held.finish();
    }
    Answer(answer)
}
#[inline(always)]
fn make(me: Locked, caller: Caller, flags: i32) -> i32 {
    let number = free_pipe(caller);
    if number == NONE {
        return -errno::NFILE;
    }
    let row = pipe_row(number);
    // Nobody looks at a free row, so an undo only has to make it free again.
    clear(row + WORD, row + pipe::WORDS);
    put(row + pipe::BLOCK, NONE);
    put(row + pipe::BYTES, kernel::SMALL_PIPE_BYTES);
    put(row + pipe::READERS, 1);
    put(row + pipe::WRITERS, 1);
    me.set(row + pipe::STATE, 1);
    put(global::PIPE_HINT, (number + 1) % at::pipes() as i32);
    let reads = new_file(me, caller, file_kind::PIPE_READ, number, access::READ);
    let writes = new_file(me, caller, file_kind::PIPE_WRITE, number, access::WRITE);
    if reads == NONE || writes == NONE {
        return -errno::NFILE;
    }
    let first = bind(me, caller, reads, flags);
    let second = if first < 0 {
        first
    } else {
        bind(me, caller, writes, flags)
    };
    if second < 0 {
        second
    } else {
        first | second << 16
    }
}
#[inline(always)]
fn free_pipe(me: Caller) -> i32 {
    let end = at::pipes() as i32
        - if get(me.process + proc::IS_PAGE) == 0 {
            kept_rows::PIPES
        } else {
            0
        };
    let hint = get(global::PIPE_HINT);
    (0..end)
        .map(|i| (hint + i) % end)
        .find(|&number| get(pipe_row(number) + pipe::STATE) == 0)
        .unwrap_or(NONE)
}
#[inline(always)]
fn new_file(me: Locked, caller: Caller, kind: i32, object: i32, access: i32) -> i32 {
    let number = free_row(caller);
    if number == NONE {
        return NONE;
    }
    let row = file_row(number);
    put(row + file::REFS, 0);
    put(row + file::FLAGS, access << kernel::FILE_ACCESS);
    put(row + file::OBJECT, object);
    put(row + file::AUX, 0);
    put(row + file::MARK, 0);
    me.set(row + file::KIND, kind);
    put(FILE_HINT, (number + 1) % kernel::MAX_FILES);
    number
}
/// The first free descriptor gets this open file.
#[inline(always)]
fn bind(me: Locked, caller: Caller, file: i32, flags: i32) -> i32 {
    let row = caller.process + proc::FDS;
    let Some(fd) = (0..fd_limit(caller)).find(|&fd| get(row + fd as u32 * FD_BYTES) == 0) else {
        return -errno::MFILE;
    };
    if fd >= get(caller.process + proc::FD_HIGH) {
        me.set(caller.process + proc::FD_HIGH, fd + 1);
    }
    me.set(row + fd as u32 * FD_BYTES, (file + 1) | flags);
    me.add(file_row(file) + file::REFS, 1);
    fd
}

/// Whether nothing outside this module looks after this end.
#[inline(always)]
pub fn can_close(number: i32) -> bool {
    !is_watched(pipe_row(number))
}
pub fn close_end(me: Locked, number: i32, kind: i32) {
    let row = pipe_row(number);
    let is_read = kind == file_kind::PIPE_READ;
    let end = row
        + if is_read {
            pipe::READERS
        } else {
            pipe::WRITERS
        };
    me.add(end, -1);
    if get(end) > 0 {
        return;
    }
    wake_waiters(
        me,
        row + if is_read {
            pipe::WRITE_WAIT
        } else {
            pipe::READ_WAIT
        },
    );
    if get(row + pipe::READERS) + get(row + pipe::WRITERS) > 0 {
        return;
    }
    if get(row + pipe::BLOCK) != NONE {
        free(me, get(row + pipe::BLOCK));
    }
    me.set(row + pipe::STATE, 0);
    put(global::PIPE_HINT, number);
}
