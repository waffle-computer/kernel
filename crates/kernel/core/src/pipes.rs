//! Pipes: `pipe`, `read` and `write`, and closing an end. Bytes go through registers, 64 at a time, because this module does
//! not see the memory of programs. So a read or a write has three parts: `*_begin` says where the bytes are, the part beside
//! the program moves them, and `*_end` lets others see it. The lock stays taken in between, and no JavaScript runs there.
use crate::area::Area;
use crate::at;
use crate::calls::{Caller, FD_BYTES, SLOT, file_row, process_row, uncovers};
use crate::files::{FILE_HINT, fd_limit, free_row};
use crate::layout::{access, file, file_kind, global, kept_rows, kernel, kernel_errno as errno, pipe, proc, store};
use crate::locked::Locked;
use crate::path::NOT_HERE;
use crate::table::*;
use core::arch::wasm32::v128;

const NONE: i32 = kernel::NONE;
const WORD: u32 = 4;
const PIPES: At = kernel::PIPE_BASE as u32 * WORD;
const BLOCKS: At = kernel::BLOCK_BASE as u32 * WORD;
const NONBLOCK: i32 = 4;
/// Block tags: 0 is free, then one per process, one per pipe.
const PIPE_TAG: i32 = kernel::MOST_PROCS + 1;
/// Lasting watches on a list, whose owner is JavaScript.
const WATCHED: u32 = kernel::MASK_WORDS as u32 * WORD;
const _: () = assert!(store::UNDO_PAIRS > 4 * kernel::MOST_PIPES);

#[inline(always)]
fn pipe_row(number: i32) -> At {
    PIPES + (number as u32 & (kernel::MOST_PIPES as u32 - 1)) * pipe::WORDS
}
#[inline(always)]
fn held(row: At) -> i32 {
    get(row + pipe::HEAD).wrapping_sub(get(row + pipe::TAIL))
}
#[inline(always)]
pub fn block_row(block: i32) -> At {
    BLOCKS + block as u32 * WORD
}
/// Where the bytes of a pipe begin.
#[inline(always)]
fn ring(number: i32) -> At {
    let block = get(pipe_row(number) + pipe::BLOCK);
    if block == NONE { small_ring(number) } else { block_at(block) }
}
#[inline(always)]
fn small_ring(number: i32) -> At {
    at::rings() + number as u32 * kernel::SMALL_PIPE_BYTES as u32
}
#[inline(always)]
fn block_at(block: i32) -> At {
    at::block_bytes() + block as u32 * kernel::BLOCK_BYTES as u32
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
/// Put the caller on a list, and answer its wake word as it is now. Whoever wakes it from here on changes that.
#[inline(always)]
pub fn wait_on(me: Locked, slot: i32, list: At) -> i32 {
    let word = list + (slot as u32 >> 5) * WORD;
    me.set(word, get(word) | 1 << (slot & 31));
    load(process_row(slot as u32) + proc::WAKE)
}

// Reading and writing

/// What a part of a read or a write begins with. The first two are results of every call that can wait.
pub struct Out(At);
impl Out {
    #[inline(always)]
    pub fn of(me: Caller) -> Out {
        Out(Area::of(me.worker).out())
    }
    /// How many bytes, or a negative answer. After `WOULD_BLOCK`, `seen` is the wake word to wait for.
    #[inline(always)]
    pub fn says(self, answer: i32, seen: i32) -> At {
        put(self.0, answer);
        put(self.0 + WORD, seen);
        self.0
    }
    /// `count` bytes from `position` on: where they are, how many come before the ring ends, and where it begins.
    #[inline(always)]
    fn bytes(self, number: i32, position: i32, count: i32) -> At {
        let size = get(pipe_row(number) + pipe::BYTES);
        let from = position & (size - 1);
        let base = ring(number);
        put(self.0 + 2 * WORD, count.min(size - from));
        put(self.0 + 3 * WORD, base as i32);
        self.says(count, base as i32 + from)
    }
}
/// The pipe behind a descriptor that is this end of one, open for this.
#[derive(Clone, Copy)]
struct End {
    number: i32,
    row: At,
    is_nonblocking: bool,
}
#[inline(always)]
fn end_of(me: Caller, fd: i32, kind: i32, access: i32) -> Option<End> {
    let word = me.descriptor(fd);
    if word == 0 {
        return None;
    }
    let row = file_row((word & kernel::FD_FILE) - 1);
    let flags = get(row + file::FLAGS);
    if get(row + file::KIND) != kind || flags & kernel::FILE_PATH_ONLY != 0 || flags >> kernel::FILE_ACCESS & access == 0 {
        return None;
    }
    let number = get(row + file::OBJECT);
    let is_nonblocking = flags & NONBLOCK != 0;
    Some(End { number, row: pipe_row(number), is_nonblocking })
}
/// A signal is due, and its handler comes first. Or the process has other threads: one may close the descriptor while this one
/// waits, and TypeScript holds the open file for that.
#[inline(always)]
pub fn is_for_typescript(me: Caller) -> bool {
    uncovers(me, get(me.thread + proc::BLOCKED))
}
#[inline(always)]
pub fn may_wait(me: Caller) -> bool {
    get(me.process + proc::THREADS) == 0 && me.thread == me.process
}

#[unsafe(no_mangle)]
pub extern "C" fn read_begin(caller: u32, fd: i32, bytes: i32) -> At {
    let me = Caller::of(caller);
    let out = Out::of(me);
    if let Some(answer) = crate::reads::kind(me, fd) {
        return out.says(answer, 0);
    }
    let Some(locked) = Locked::begin(me.worker) else {
        return out.says(NOT_HERE, 0);
    };
    let Some(end) = end_of(me, fd, file_kind::PIPE_READ, access::READ).filter(|end| !is_for_typescript(me) && !is_watched(end.row)) else {
        locked.give_up();
        return out.says(NOT_HERE, 0);
    };
    let held = held(end.row);
    if held > 0 {
        return out.bytes(end.number, get(end.row + pipe::TAIL), held.min(bytes));
    }
    if get(end.row + pipe::WRITERS) == 0 || end.is_nonblocking || !may_wait(me) {
        let is_over = get(end.row + pipe::WRITERS) == 0;
        locked.give_up();
        let cannot = if end.is_nonblocking { -errno::AGAIN } else { NOT_HERE };
        return out.says(if is_over { 0 } else { cannot }, 0);
    }
    let seen = wait_on(locked, (caller & SLOT) as i32, end.row + pipe::READ_WAIT);
    locked.finish();
    out.says(kernel::WOULD_BLOCK, seen)
}
/// The bytes are out. `fd` and the lock are as they were.
#[unsafe(no_mangle)]
pub extern "C" fn read_end(caller: u32, fd: i32, count: i32) {
    let me = Caller::of(caller);
    let locked = Locked { worker: me.worker };
    let Some(end) = end_of(me, fd, file_kind::PIPE_READ, access::READ) else {
        return locked.give_up();
    };
    let before = held(end.row);
    let size = get(end.row + pipe::BYTES);
    locked.add(end.row + pipe::TAIL, count);
    let need = get(end.row + pipe::NEED);
    // Only when it was too little before. Whoever watches for changes hears of each one once.
    if need != 0 && size - before < need && size - before + count >= need {
        locked.set(end.row + pipe::NEED, 0);
        wake_waiters(locked, end.row + pipe::WRITE_WAIT);
    }
    locked.finish();
}

/// `bytes` is not 0. A write of up to `PIPE_BUF` goes in whole or not at all.
#[unsafe(no_mangle)]
pub extern "C" fn write_begin(caller: u32, fd: i32, bytes: i32) -> At {
    let me = Caller::of(caller);
    let out = Out::of(me);
    let Some(locked) = Locked::begin(me.worker) else {
        return out.says(NOT_HERE, 0);
    };
    let Some(end) = end_of(me, fd, file_kind::PIPE_WRITE, access::WRITE).filter(|end| !is_for_typescript(me) && !is_watched(end.row)) else {
        locked.give_up();
        return out.says(NOT_HERE, 0);
    };
    if get(end.row + pipe::READERS) == 0 {
        locked.give_up();
        return out.says(-errno::PIPE, 0);
    }
    let held = held(end.row);
    if bytes > get(end.row + pipe::BYTES) - held {
        grow(locked, end.number);
    }
    let room = get(end.row + pipe::BYTES) - held;
    if room > 0 && (bytes > kernel::PIPE_BUF || room >= bytes) {
        return out.bytes(end.number, get(end.row + pipe::HEAD), room.min(bytes));
    }
    if end.is_nonblocking || !may_wait(me) {
        locked.finish();
        return out.says(if end.is_nonblocking { -errno::AGAIN } else { NOT_HERE }, 0);
    }
    let least = bytes.min(kernel::PIPE_BUF);
    let need = get(end.row + pipe::NEED);
    if need == 0 || least < need {
        locked.set(end.row + pipe::NEED, least);
    }
    let seen = wait_on(locked, (caller & SLOT) as i32, end.row + pipe::WRITE_WAIT);
    locked.finish();
    out.says(kernel::WOULD_BLOCK, seen)
}
/// The bytes are in, behind what others can read yet.
#[unsafe(no_mangle)]
pub extern "C" fn write_end(caller: u32, fd: i32, count: i32) {
    let me = Caller::of(caller);
    let locked = Locked { worker: me.worker };
    let Some(end) = end_of(me, fd, file_kind::PIPE_WRITE, access::WRITE) else {
        return locked.give_up();
    };
    locked.add(end.row + pipe::HEAD, count);
    wake_waiters(locked, end.row + pipe::READ_WAIT);
    locked.finish();
}
/// 64 bytes into a ring. The part beside a program asks only for places that `write` has told it.
#[unsafe(no_mangle)]
pub extern "C" fn store_bytes(to: At, a: v128, b: v128, c: v128, d: v128) {
    put_vector(to, a);
    put_vector(to + 16, b);
    put_vector(to + 32, c);
    put_vector(to + 48, d);
}
#[unsafe(no_mangle)]
pub extern "C" fn store_long(to: At, value: u64) {
    put_long(to, value);
}
/// Fewer than 8 bytes, and not one more: what follows may not have been read yet.
#[unsafe(no_mangle)]
pub extern "C" fn store_part(to: At, bytes: u32, value: u64) {
    for index in 0..bytes & 7 {
        put_byte(to + index, (value >> (index * 8)) as u8);
    }
}
#[unsafe(no_mangle)]
pub extern "C" fn take_long(from: At) -> u64 {
    get_long(from)
}

// Room

/// Give a pipe a block in place of its small ring, if it has none and there is one.
#[inline(never)]
fn grow(me: Locked, number: i32) {
    let row = pipe_row(number);
    if get(row + pipe::BLOCK) != NONE || !has_spare_block(me) {
        return;
    }
    let block = allocate(me, PIPE_TAG + number, at::blocks() as i32 - kept_rows::BLOCKS);
    if block == NONE {
        return;
    }
    let (from, to) = (small_ring(number), block_at(block));
    // Its bytes keep their places in the stream, which may go around the end of the small ring.
    let head = get(row + pipe::HEAD);
    let mut position = get(row + pipe::TAIL);
    while position != head {
        let in_small = position & (kernel::SMALL_PIPE_BYTES - 1);
        let count = head.wrapping_sub(position).min(kernel::SMALL_PIPE_BYTES - in_small);
        carry(from + in_small as u32, to + (position & (kernel::BLOCK_BYTES - 1)) as u32, count as u32);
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
    let block = if first == NONE && take_back(me) { free_block(end) } else { first };
    if block != NONE {
        me.set(block_row(block), tag);
        me.add(global::BLOCKS, 1);
    }
    block
}
fn free_block(end: i32) -> i32 {
    (0..end).find(|&block| get(block_row(block)) == 0).unwrap_or(NONE)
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
pub extern "C" fn pipe(caller: u32, flags: i32) -> i32 {
    let me = Caller::of(caller);
    let Some(locked) = Locked::begin(me.worker) else {
        return NOT_HERE;
    };
    let answer = make(locked, me, if flags & CLOSES_WITH_EXEC != 0 { kernel::FD_CLOEXEC } else { 0 });
    if answer < 0 {
        locked.undo();
        locked.give_up();
    } else {
        locked.finish();
    }
    answer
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
    let second = if first < 0 { first } else { bind(me, caller, writes, flags) };
    if second < 0 { second } else { first | second << 16 }
}
#[inline(always)]
fn free_pipe(me: Caller) -> i32 {
    let end = at::pipes() as i32 - if get(me.process + proc::IS_PAGE) == 0 { kept_rows::PIPES } else { 0 };
    let hint = get(global::PIPE_HINT);
    (0..end).map(|i| (hint + i) % end).find(|&number| get(pipe_row(number) + pipe::STATE) == 0).unwrap_or(NONE)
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
    let end = row + if is_read { pipe::READERS } else { pipe::WRITERS };
    me.add(end, -1);
    if get(end) > 0 {
        return;
    }
    wake_waiters(me, row + if is_read { pipe::WRITE_WAIT } else { pipe::READ_WAIT });
    if get(row + pipe::READERS) + get(row + pipe::WRITERS) > 0 {
        return;
    }
    if get(row + pipe::BLOCK) != NONE {
        free(me, get(row + pipe::BLOCK));
    }
    me.set(row + pipe::STATE, 0);
    put(global::PIPE_HINT, number);
}
