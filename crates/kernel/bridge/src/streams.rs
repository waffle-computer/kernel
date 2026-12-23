//! The calls that may have to wait: `read`, `write` and `waitid`, and `pipe2`. The kernel answers `WOULD_BLOCK` when a call
//! cannot go on. Then this asks JavaScript to wait, and makes the call again. How far a call has come is on the program's own
//! stack, which the engine puts aside with everything else.
use crate::*;

const WOULD_BLOCK: i32 = -0x1_0000;
/// The descriptor is a file, which is read in another way.
const IS_FILE: i32 = WOULD_BLOCK - 1;
/// A read of a file asks the disk this often. More means that its pages push each other out of memory.
const MOST_WAITS: u32 = 32;
/// So often a file may change during a read, before TypeScript takes the lock for it.
const MOST_CHANGES: u32 = 64;
const PIPE: i32 = 64;
const PIECE_BYTES: u32 = 8;
const MOST_PIECES: u32 = 1024;
const PIPE_BUF: u32 = 4096;
/// Moving so many bytes counts as one call more.
const BYTES_PER_CALL_BITS: u32 = 14;
const REGISTERS: u32 = 64;
const LONG: u32 = 8;

/// Where bytes are in the ring of a pipe. The kernel's lock is taken while `count` is above 0.
#[derive(Clone, Copy)]
struct Part {
    count: i32,
    at: u32,
    /// How many come before the ring ends, and where it goes on.
    first: u32,
    rest: u32,
}
macro_rules! part {
    ($call:literal, $fd:ident, $bytes:ident) => {{
        let (count, at, first, rest): (i32, u32, u32, u32);
        asm!(
            "local.get {caller}", "local.get {fd}", "local.get {bytes}",
            concat!("call ", $call),
            "local.set {rest}", "local.set {first}", "local.set {at}", "local.set {count}",
            caller = in(local) caller(), fd = in(local) $fd, bytes = in(local) $bytes,
            count = out(local) count, at = out(local) at, first = out(local) first, rest = out(local) rest,
            options(nostack),
        );
        Part { count, at, first, rest }
    }};
}
impl Part {
    /// Where the byte `offset` is, and how many follow it before the ring ends.
    #[inline(always)]
    fn from(self, offset: u32) -> (u32, u32) {
        if offset < self.first { (self.at + offset, self.first - offset) } else { (self.rest + offset - self.first, u32::MAX) }
    }
}
#[inline(always)]
unsafe fn piece(pieces: u32, index: u32) -> (u32, u32) {
    (read::<u32>(pieces + index * PIECE_BYTES), read::<u32>(pieces + index * PIECE_BYTES + 4))
}
#[inline(always)]
fn spend(bytes: i32) {
    set_budget(budget() - (bytes >> BYTES_PER_CALL_BITS));
}

// Reading

#[unsafe(no_mangle)]
pub unsafe extern "C" fn fd_read(fd: i32, pieces: u32, count: u32, out: u32) -> i32 {
    let is_usual = has_turns(0) && count <= MOST_PIECES && holds(pieces, count * PIECE_BYTES) && holds(out, 4);
    let result = if is_usual { read_pieces(fd, pieces, count) } else { NOT_HERE };
    if result == NOT_HERE {
        missed(Call::Read, 0, 0);
        return slow::fd_read(fd, pieces, count, out);
    }
    if result < 0 {
        return answer(Call::Read, -result, 0);
    }
    write(out, result);
    spend(result);
    answer(Call::Read, 0, 0)
}
/// How much came, or a negative answer when nothing did.
#[inline(always)]
unsafe fn read_pieces(fd: i32, pieces: u32, count: u32) -> i32 {
    // With nothing to read there is still a descriptor to look at.
    let mut total = NOT_HERE;
    let mut is_file = false;
    for index in 0..count {
        let (to, bytes) = piece(pieces, index);
        if bytes == 0 {
            continue;
        }
        let is_first = total == NOT_HERE;
        let mut came = if !holds(to, bytes) {
            NOT_HERE
        } else if is_file {
            IS_FILE
        } else {
            read_piece(fd, to, bytes, is_first)
        };
        if came == IS_FILE {
            is_file = true;
            came = read_file(fd, to, bytes);
        }
        if came < 0 {
            return if is_first { came } else { total };
        }
        total = if is_first { came } else { total + came };
        if (came as u32) < bytes {
            break;
        }
    }
    total
}
/// Only the first piece waits. For a file it answers `IS_FILE`.
#[inline(always)]
unsafe fn read_piece(fd: i32, to: u32, bytes: u32, waits: bool) -> i32 {
    loop {
        let part = part!("read", fd, bytes);
        if part.count == WOULD_BLOCK && waits {
            let errno = slow::wait(part.at as i32);
            if errno != 0 {
                return -errno;
            }
            continue;
        }
        if part.count > 0 {
            copy_out(part, to);
            read_end(caller(), fd, part.count);
        }
        return part.count;
    }
}
/// Programs seldom expect fewer bytes of a file than there are, so every piece waits for the disk.
#[inline(never)]
unsafe fn read_file(fd: i32, to: u32, bytes: u32) -> i32 {
    let mut waits = 0;
    let mut changes = 0;
    let result = loop {
        let part = part!("read_file", fd, bytes);
        if part.count == WOULD_BLOCK {
            waits += 1;
            let errno = if waits > MOST_WAITS { return NOT_HERE } else { slow::wait(part.at as i32) };
            if errno != 0 {
                break -errno;
            }
            continue;
        }
        if part.count <= 0 {
            break part.count;
        }
        copy_file(fd, to, part.count as u32);
        if file_end(caller(), fd, part.at as i32, part.count) != 0 {
            break part.count;
        }
        changes += 1;
        if changes > MOST_CHANGES {
            return NOT_HERE;
        }
    };
    if waits > 0 && result != NOT_HERE {
        file_over(caller());
    }
    result
}
#[inline(always)]
unsafe fn copy_file(fd: i32, to: u32, bytes: u32) {
    let mut done = 0;
    while done < bytes {
        let part = file_part(caller(), fd, done as i32);
        let (from, count) = (part as u32, ((part >> 32) as u32).min(bytes - done));
        if from == 0 {
            asm!("local.get {}", "i32.const 0", "local.get {}", "memory.fill 0", in(local) to + done, in(local) count, options(nostack));
        } else {
            out_of(from, to + done, count);
        }
        done += count;
    }
}
#[inline(always)]
unsafe fn copy_out(part: Part, to: u32) {
    let count = part.count as u32;
    out_of(part.at, to, count.min(part.first));
    if count > part.first {
        out_of(part.rest, to + part.first, count - part.first);
    }
}
#[inline(never)]
unsafe fn out_of(mut from: u32, mut to: u32, mut bytes: u32) {
    while bytes >= REGISTERS {
        out_whole(from, to);
        (from, to, bytes) = (from + REGISTERS, to + REGISTERS, bytes - REGISTERS);
    }
    while bytes >= LONG {
        write(to, take_long(from));
        (from, to, bytes) = (from + LONG, to + LONG, bytes - LONG);
    }
    if bytes == 0 {
        return;
    }
    // Not one more: what follows is the program's.
    let mut rest = take_long(from);
    for index in 0..bytes {
        write(to + index, rest as u8);
        rest >>= 8;
    }
}

// Writing

/// How far a write came, and the errno that ended it, 0 or `NOT_HERE`.
#[derive(Clone, Copy)]
struct Written {
    done: u32,
    errno: i32,
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fd_write(fd: i32, pieces: u32, count: u32, out: u32) -> i32 {
    let is_usual = has_turns(0) && count <= MOST_PIECES && holds(pieces, count * PIECE_BYTES) && holds(out, 4);
    let Written { done, errno } = if is_usual { write_pieces(fd, pieces, count) } else { Written { done: 0, errno: NOT_HERE } };
    if errno == NOT_HERE {
        missed(Call::Write, 0, 0);
        // TypeScript goes on behind what is out already.
        if done > 0 {
            slow::progress(done);
        }
        return slow::fd_write(fd, pieces, count, out);
    }
    if done == 0 {
        return answer(Call::Write, errno, 0);
    }
    write(out, done);
    spend(done as i32);
    answer(Call::Write, 0, 0)
}
/// A write that waits goes on until everything is out. Several pieces of up to `PIPE_BUF` bytes together are one write.
#[inline(always)]
unsafe fn write_pieces(fd: i32, pieces: u32, count: u32) -> Written {
    let mut total: u64 = 0;
    for index in 0..count {
        let (from, bytes) = piece(pieces, index);
        if !holds(from, bytes) {
            return Written { done: 0, errno: NOT_HERE };
        }
        total += bytes as u64;
    }
    if total == 0 {
        return Written { done: 0, errno: NOT_HERE };
    }
    if total <= PIPE_BUF as u64 {
        return write_whole(fd, pieces, count, total as u32);
    }
    let mut done = 0;
    for index in 0..count {
        let (from, bytes) = piece(pieces, index);
        let written = write_piece(fd, from, bytes);
        done += written.done;
        if written.errno != 0 {
            return Written { done, errno: written.errno };
        }
    }
    Written { done, errno: 0 }
}
/// Ask for room, and wait for it. A negative count is the answer of the call.
#[inline(always)]
unsafe fn room(fd: i32, bytes: u32) -> Part {
    loop {
        let part = part!("write", fd, bytes);
        if part.count == -PIPE {
            return Part { count: -slow::broken_pipe(), ..part };
        }
        if part.count != WOULD_BLOCK {
            return part;
        }
        let errno = slow::wait(part.at as i32);
        if errno != 0 {
            return Part { count: -errno, ..part };
        }
    }
}
#[inline(always)]
unsafe fn write_whole(fd: i32, pieces: u32, count: u32, bytes: u32) -> Written {
    let part = room(fd, bytes);
    if part.count < 0 {
        return Written { done: 0, errno: errno_of(part.count) };
    }
    let done = part.count as u32;
    let mut offset = 0;
    for index in 0..count {
        let (from, bytes) = piece(pieces, index);
        // A handler that ran meanwhile may have changed the list.
        let bytes = bytes.min(done - offset);
        if holds(from, bytes) {
            copy_in(part, offset, from, bytes);
        }
        offset += bytes;
    }
    write_end(caller(), fd, part.count);
    Written { done, errno: 0 }
}
#[inline(always)]
fn errno_of(answer: i32) -> i32 {
    if answer == NOT_HERE { NOT_HERE } else { -answer }
}
#[inline(always)]
unsafe fn write_piece(fd: i32, from: u32, bytes: u32) -> Written {
    let mut done: u32 = 0;
    while done < bytes {
        let part = room(fd, bytes - done);
        if part.count < 0 {
            return Written { done, errno: errno_of(part.count) };
        }
        copy_in(part, 0, from + done, part.count as u32);
        write_end(caller(), fd, part.count);
        done += part.count as u32;
    }
    Written { done, errno: 0 }
}
#[inline(always)]
unsafe fn copy_in(part: Part, offset: u32, from: u32, bytes: u32) {
    let (at, room) = part.from(offset);
    into(at, from, bytes.min(room));
    if bytes > room {
        into(part.rest, from + room, bytes - room);
    }
}
#[inline(never)]
unsafe fn into(mut to: u32, mut from: u32, mut bytes: u32) {
    while bytes >= REGISTERS {
        asm!(
            "local.get {to}",
            "local.get {from}", "v128.load 0:p2align=0",
            "local.get {from}", "v128.load 16:p2align=0",
            "local.get {from}", "v128.load 32:p2align=0",
            "local.get {from}", "v128.load 48:p2align=0",
            "call store_bytes",
            to = in(local) to, from = in(local) from, options(nostack),
        );
        (from, to, bytes) = (from + REGISTERS, to + REGISTERS, bytes - REGISTERS);
    }
    while bytes >= LONG {
        store_long(to, read::<u64>(from));
        (from, to, bytes) = (from + LONG, to + LONG, bytes - LONG);
    }
    if bytes == 0 {
        return;
    }
    let mut rest = 0u64;
    for index in 0..bytes {
        rest |= (read::<u8>(from + index) as u64) << (index * 8);
    }
    store_part(to, bytes, rest);
}

// Pipes and children

#[unsafe(no_mangle)]
pub unsafe extern "C" fn pipe2(out: u32, flags: i32) -> i32 {
    let ends = if has_turns(0) && holds(out, 8) { pipe(caller(), flags) } else { NOT_HERE };
    if ends == NOT_HERE {
        missed(Call::Pipe, 0, 0);
        return slow::pipe2(out, flags);
    }
    if ends < 0 {
        return answer(Call::Pipe, ends, 0);
    }
    write(out, ends & 0xffff);
    write(out + 4, ends >> 16);
    answer(Call::Pipe, 0, 0)
}

/// POSIX's options, as libc passes them, and what the kernel takes: two options, and the events above them.
const NO_HANG: i32 = 1;
const STOPPED: i32 = 2;
const EXITED: i32 = 4;
const CONTINUED: i32 = 8;
const NO_WAIT: i32 = 0x0100_0000;
const WITH_USAGE: i32 = 0x0200_0000;
const EVENTS: u32 = 8;
const CHILD_SIGNAL: i32 = 17;
/// How a child's status says that it stopped or went on, and what the program hears.
const HAS_STOPPED: i32 = 0x7f;
const HAS_CONTINUED: i32 = 0xffff;
const SENT: i32 = 0x10000;
const CONTINUE_SIGNAL: i32 = 18;

struct Child {
    answer: i32,
    pid: i32,
    status: i32,
}
#[inline(always)]
unsafe fn ask(kind: i32, id: i32, how: i32) -> Child {
    let (answer, pid, status): (i32, i32, i32);
    asm!(
        "local.get {caller}", "local.get {kind}", "local.get {id}", "local.get {how}", "call wait", "local.set {status}", "local.set {pid}", "local.set {answer}",
        caller = in(local) caller(), kind = in(local) kind, id = in(local) id, how = in(local) how,
        status = out(local) status, pid = out(local) pid, answer = out(local) answer, options(nostack),
    );
    Child { answer, pid, status }
}
/// The code and the value of `siginfo` for a status.
#[inline(always)]
fn told(status: i32) -> (i32, i32) {
    let signal = status & HAS_STOPPED;
    if status == HAS_CONTINUED {
        return (6, CONTINUE_SIGNAL);
    }
    if status == SENT {
        return (0, 0);
    }
    if signal == HAS_STOPPED {
        return (5, status >> 8 & 0xff);
    }
    if signal != 0 { (2, signal) } else { (1, status >> 8 & 0xff) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn waitid(kind: i32, id: i32, options: i32, out: u32) -> i32 {
    let has_events = options & (EXITED | STOPPED | CONTINUED) != 0;
    let bytes = if options & WITH_USAGE != 0 { 32 } else { 20 };
    if !has_turns(0) || !has_events || !holds(out, bytes) {
        missed(Call::Wait, 0, 0);
        return slow::waitid(kind, id, options, out);
    }
    let ended = (options & EXITED != 0) as i32;
    let events = ended | options & STOPPED | (options & CONTINUED) >> 1;
    let how = options & NO_HANG | ((options & NO_WAIT != 0) as i32) << 1 | events << EVENTS;
    loop {
        let child = ask(kind, id, how);
        if child.answer == NOT_HERE {
            missed(Call::Wait, 0, 0);
            return slow::waitid(kind, id, options, out);
        }
        if child.answer == WOULD_BLOCK {
            let errno = slow::wait_for_child(child.pid);
            if errno != 0 {
                return answer(Call::Wait, -errno, 0);
            }
            continue;
        }
        if child.answer < 0 {
            return answer(Call::Wait, child.answer, 0);
        }
        let (code, value) = if child.pid == 0 { (0, 0) } else { told(child.status) };
        write(out, child.pid);
        write(out + 4, code);
        write(out + 8, value);
        write(out + 12, 0);
        write(out + 16, if child.pid == 0 { 0 } else { CHILD_SIGNAL });
        if bytes > 20 {
            write(out + 24, 0u64);
        }
        return answer(Call::Wait, 0, 0);
    }
}
