//! The memory of the program. Every look into it is in this file: other threads may write it at any moment, so what is read
//! once is used once, and each address is checked right before it is used.
use abi::REGISTERS;
use abi::layout::{area, wire};
use core::arch::{asm, global_asm, wasm32::memory_size};

use crate::caller;

// How large the memory was when that last mattered. It only ever grows.
global_asm!(".globaltype known, i64", "known:");

/// Whether so many bytes from `at` on are in the memory. It never says yes for bytes that go around its end.
#[inline(always)]
pub fn holds(at: u32, bytes: u32) -> bool {
    let end = at as u64 + bytes as u64;
    let known: u64;
    unsafe {
        asm!("global.get known", "local.set {}", out(local) known, options(pure, readonly, nostack))
    };
    end <= known || has_grown(end)
}
/// Asking for the size leaves Wasm in Firefox, so it is not done for every call.
#[inline(never)]
fn has_grown(end: u64) -> bool {
    let size = (memory_size(0) as u64) << 16;
    unsafe { asm!("local.get {}", "global.set known", in(local) size, options(nostack)) };
    end <= size
}
/// The caller has asked `holds`.
#[inline(always)]
pub unsafe fn write<T>(at: u32, value: T) {
    (at as *mut T).write_unaligned(value);
}
/// The caller has asked `holds`. Volatile, so that the compiler does not read it a second time.
#[inline(always)]
pub unsafe fn read(at: u32) -> u32 {
    let value;
    asm!("local.get {}", "i32.load 0:p2align=0", "local.set {}", in(local) at, out(local) value, options(readonly, nostack));
    value
}
#[inline(always)]
pub unsafe fn read_long(at: u32) -> u64 {
    let value;
    asm!("local.get {}", "i64.load 0:p2align=0", "local.set {}", in(local) at, out(local) value, options(readonly, nostack));
    value
}
#[inline(always)]
unsafe fn read_byte(at: u32) -> u32 {
    let value;
    asm!("local.get {}", "i32.load8_u 0", "local.set {}", in(local) at, out(local) value, options(readonly, nostack));
    value
}

// Between the program and the stage

global_asm!(
    ".functype put (i32, i32, v128, v128, v128, v128) -> ()",
    ".import_module put, kernel",
    ".import_name put, put",
    ".functype take (i32, i32) -> (v128, v128, v128, v128)",
    ".import_module take, kernel",
    ".import_name take, take",
    // 64 bytes from the stage into the program's memory. Rust's inline assembly has no operands of this size.
    ".globl take_whole",
    ".type take_whole, @function",
    "take_whole:",
    ".functype take_whole (i32, i32, i32) -> ()",
    ".local v128, v128, v128, v128",
    "local.get 0",
    "local.get 1",
    "call take",
    "local.set 6",
    "local.set 5",
    "local.set 4",
    "local.set 3",
    "local.get 2",
    "local.get 3",
    "v128.store 0:p2align=0",
    "local.get 2",
    "local.get 4",
    "v128.store 16:p2align=0",
    "local.get 2",
    "local.get 5",
    "v128.store 32:p2align=0",
    "local.get 2",
    "local.get 6",
    "v128.store 48:p2align=0",
    "end_function",
);
unsafe extern "C" {
    fn take_whole(caller: u32, offset: u32, to: u32);
}
/// JavaScript copies many bytes at once faster than registers do. It does so while nobody has the lock.
mod stage {
    #[link(wasm_import_module = "stage")]
    unsafe extern "C" {
        pub fn fill(from: u32, offset: u32, bytes: u32);
        pub fn empty(offset: u32, to: u32, bytes: u32);
    }
}
mod kernel {
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub fn put_long(caller: u32, offset: u32, value: u64);
        pub fn take_long(caller: u32, offset: u32) -> u64;
    }
}

const LONG: u32 = 8;
/// From so many bytes on, JavaScript copies them faster than registers do.
const FOR_JAVASCRIPT: u32 = 2048;

/// 64 bytes of the program onto the stage. The caller has asked `holds`.
#[inline(always)]
unsafe fn put_whole(offset: u32, from: u32) {
    asm!(
        "local.get {caller}",
        "local.get {offset}",
        "local.get {from}", "v128.load 0:p2align=0",
        "local.get {from}", "v128.load 16:p2align=0",
        "local.get {from}", "v128.load 32:p2align=0",
        "local.get {from}", "v128.load 48:p2align=0",
        "call put",
        caller = in(local) caller(), offset = in(local) offset, from = in(local) from,
        options(nostack),
    );
}
/// Bytes of the program onto the stage. The caller has asked `holds`.
#[inline(never)]
unsafe fn put(mut offset: u32, mut from: u32, mut bytes: u32) {
    if bytes >= FOR_JAVASCRIPT {
        return stage::fill(from, offset, bytes);
    }
    while bytes >= REGISTERS {
        put_whole(offset, from);
        (offset, from, bytes) = (offset + REGISTERS, from + REGISTERS, bytes - REGISTERS);
    }
    while bytes >= LONG {
        kernel::put_long(caller(), offset, read_long(from));
        (offset, from, bytes) = (offset + LONG, from + LONG, bytes - LONG);
    }
    if bytes == 0 {
        return;
    }
    let mut rest = 0;
    for index in 0..bytes {
        rest |= (read_byte(from + index) as u64) << (index * 8);
    }
    kernel::put_long(caller(), offset, rest);
}
/// Bytes from the stage into the program. The caller has asked `holds`.
#[inline(never)]
unsafe fn take(mut offset: u32, mut to: u32, mut bytes: u32) {
    if bytes >= FOR_JAVASCRIPT {
        return stage::empty(offset, to, bytes);
    }
    while bytes >= REGISTERS {
        take_whole(caller(), offset, to);
        (offset, to, bytes) = (offset + REGISTERS, to + REGISTERS, bytes - REGISTERS);
    }
    while bytes >= LONG {
        write(to, kernel::take_long(caller(), offset));
        (offset, to, bytes) = (offset + LONG, to + LONG, bytes - LONG);
    }
    if bytes == 0 {
        return;
    }
    // Not one more: what follows is the program's.
    let mut rest = kernel::take_long(caller(), offset);
    for index in 0..bytes {
        write(to + index, rest as u8);
        rest >>= 8;
    }
}

// Paths

/// Whether the path can go to the kernel: its first 64 bytes in registers, and one that is longer over the stage before that. One
/// so close to the end of the memory that a whole piece cannot be read is left to JavaScript.
#[inline(always)]
pub unsafe fn send_path(at: u32, bytes: u32) -> bool {
    if bytes > REGISTERS {
        return send_long_path(at, bytes);
    }
    holds(at, REGISTERS)
}
#[inline(never)]
unsafe fn send_long_path(at: u32, bytes: u32) -> bool {
    if bytes > area::LONGEST_PATH || !holds(at, bytes.next_multiple_of(REGISTERS)) {
        return false;
    }
    for index in 0..bytes.div_ceil(REGISTERS) {
        put_whole(index * REGISTERS, at + index * REGISTERS);
    }
    true
}

// Lists of pieces, as `readv` and `writev` have them

/// An address and a length.
const PIECE_BYTES: u32 = 8;
/// One call moves no more, as on Linux: the largest count that ends with a page.
const LONGEST_CALL: u32 = 0x7fff_f000;

/// How many bytes all pieces have together, cut to what one call moves. Nothing when the list or a piece is not in the memory.
#[inline(always)]
pub unsafe fn total(pieces: u32, count: u32) -> Option<u32> {
    if count > wire::MOST_PIECES as u32 || !holds(pieces, count * PIECE_BYTES) {
        return None;
    }
    let mut total = 0;
    for index in 0..count {
        let at = read(pieces + index * PIECE_BYTES);
        let bytes = read(pieces + index * PIECE_BYTES + 4);
        if !holds(at, bytes) {
            return None;
        }
        // Neither is over 4 GiB, so the sum of two is right in 64 bits.
        total = (total as u64 + bytes as u64).min(LONGEST_CALL as u64) as u32;
    }
    Some(total)
}
/// How far a call has come in its list. It reads each piece once, when it gets there, and keeps it. A piece that another thread
/// has put outside the memory since `total` looked ends the list.
#[derive(Clone, Copy)]
pub struct Cursor {
    next: u32,
    left: u32,
    at: u32,
    bytes: u32,
}
impl Cursor {
    /// `total` has looked at this list.
    #[inline(always)]
    pub fn new(pieces: u32, count: u32) -> Cursor {
        Cursor {
            next: pieces,
            left: count,
            at: 0,
            bytes: 0,
        }
    }
    /// The next bytes that are together, `most` of them or fewer, and none at the end.
    #[inline(always)]
    unsafe fn run(&mut self, most: u32) -> (u32, u32) {
        while self.bytes == 0 {
            if self.left == 0 {
                return (0, 0);
            }
            self.at = read(self.next);
            self.bytes = read(self.next + 4);
            self.next += PIECE_BYTES;
            self.left -= 1;
        }
        let bytes = self.bytes.min(most);
        let at = self.at;
        if !holds(at, bytes) {
            (self.left, self.bytes) = (0, 0);
            return (0, 0);
        }
        self.at += bytes;
        self.bytes -= bytes;
        (at, bytes)
    }
    /// Puts the next `most` bytes onto the stage. Answers how many there were.
    #[inline(always)]
    pub unsafe fn gather(&mut self, most: u32) -> u32 {
        let mut done = 0;
        while done < most {
            let (from, bytes) = self.run(most - done);
            if bytes == 0 {
                break;
            }
            put(done, from, bytes);
            done += bytes;
        }
        done
    }
    /// Puts the first `most` bytes of the stage where the list says. Answers how many had a place.
    #[inline(always)]
    pub unsafe fn scatter(&mut self, most: u32) -> u32 {
        let mut done = 0;
        while done < most {
            let (to, bytes) = self.run(most - done);
            if bytes == 0 {
                break;
            }
            take(done, to, bytes);
            done += bytes;
        }
        done
    }
    /// Goes on by so many bytes and moves none.
    #[inline(always)]
    pub unsafe fn skip(&mut self, most: u32) {
        let mut done = 0;
        while done < most {
            let (_, bytes) = self.run(most - done);
            if bytes == 0 {
                return;
            }
            done += bytes;
        }
    }
}
