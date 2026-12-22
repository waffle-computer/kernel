//! The part of a system call that is beside the program. It sees the program's memory and nothing else: bytes go to the
//! kernel in registers, and results come back the same way. Each instance of a program has one of its own.
//!
//! Every function has the signature of the import it stands in for. What the kernel answers with `NOT_HERE`, and anything
//! unusual, goes on to the import that was there before, as if this module did not exist.
#![no_std]
#![feature(asm_experimental_arch)]

use core::arch::{asm, global_asm, wasm32::memory_size};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// `current` says who is calling: the process's slot, and its Worker's number above that. The host sets it when a process
// enters the instance. A program gets functions from this module and never the global.
//
// `known` is how large the program's memory was when that last mattered. It only ever grows.
//
// `budget` is how many more calls the programs of this Worker may make before the next look at the clock.
global_asm!(
    ".globaltype current, i32",
    ".globl current",
    "current:",
    ".globaltype known, i64",
    "known:",
    ".globaltype budget, i32",
    ".import_module budget, turns",
    ".import_name budget, budget",
    ".functype stat (i32, i32, i32, i32, v128, v128, v128, v128) -> (i32, i64, i64, i64, f64, f64, f64, f64)",
    ".import_module stat, kernel",
    ".import_name stat, stat",
    ".functype piece (i32, i32, v128, v128, v128, v128) -> ()",
    ".import_module piece, kernel",
    ".import_name piece, piece",
    ".functype open (i32, i32, i32, i32, i32, i32, v128, v128, v128, v128) -> (i32)",
    ".import_module open, kernel",
    ".import_name open, open",
);
#[link(wasm_import_module = "kernel")]
unsafe extern "C" {
    fn mask(caller: u32, change: i32, bits: i32) -> i64;
    fn close(caller: u32, fd: i32) -> i32;
    fn dup(caller: u32, fd: i32, target: i32, exact: i32, cloexec: i32) -> i32;
}
#[link(wasm_import_module = "turns")]
unsafe extern "C" {
    /// May suspend the program.
    fn give_way();
}
/// The imports as they were.
mod slow {
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        pub fn signal_mask(how: i32, set: u32, old: u32) -> i32;
        pub fn fd_close(fd: i32) -> i32;
        pub fn dup(fd: i32) -> i32;
        pub fn fd_dup(fd: i32, target: i32, flags: i32) -> i32;
        pub fn path_open(directory: i32, follow: i32, path: u32, bytes: u32, flags: i32, rights: u64, inheriting: u64, fd_flags: i32, out: u32) -> i32;
        pub fn path_open_mode(directory: i32, follow: i32, path: u32, bytes: u32, flags: i32, rights: u64, inheriting: u64, fd_flags: i32, mode: i32, out: u32) -> i32;
        pub fn path_filestat_get(directory: i32, flags: i32, path: u32, bytes: u32, out: u32) -> i32;
        pub fn path_filestat_ext(directory: i32, flags: i32, path: u32, bytes: u32, out: u32, size: u32) -> i32;
    }
}

const NOT_HERE: i32 = i32::MIN;
const EFAULT: i32 = 21;
const EINVAL: i32 = 28;
const FOLLOW: i32 = 1;
/// The path comes in pieces of this many bytes.
const PIECE: u32 = 64;
const LONGEST_PATH: u32 = 4095;

#[inline(always)]
fn caller() -> u32 {
    let value: u32;
    unsafe { asm!("global.get current", "local.set {}", out(local) value, options(pure, readonly, nostack)) };
    value
}
#[inline(always)]
fn holds(at: u32, bytes: u32) -> bool {
    let end = at as u64 + bytes as u64;
    let known: u64;
    unsafe { asm!("global.get known", "local.set {}", out(local) known, options(pure, readonly, nostack)) };
    end <= known || has_grown(end)
}
/// Asking for the size leaves Wasm in Firefox, so it is not done for every call.
#[inline(never)]
fn has_grown(end: u64) -> bool {
    let size = (memory_size(0) as u64) << 16;
    unsafe { asm!("local.get {}", "global.set known", in(local) size, options(nostack)) };
    end <= size
}
/// End a call that needed no JavaScript.
#[inline(always)]
fn answer(result: i32) -> i32 {
    count();
    let left: i32;
    unsafe {
        asm!("global.get budget", "i32.const 1", "i32.sub", "local.tee {}", "global.set budget", out(local) left, options(nostack));
        if left <= 0 {
            give_way();
        }
    }
    result
}
/// Count an answer that needed no JavaScript. Only in the build for tests.
#[cfg(feature = "checked")]
global_asm!(".globaltype taken, i32", ".import_module taken, test", ".import_name taken, taken");
#[inline(always)]
fn count() {
    #[cfg(feature = "checked")]
    unsafe {
        asm!("global.get taken", "i32.const 1", "i32.add", "global.set taken", options(nostack))
    };
}
#[inline(always)]
unsafe fn write<T>(at: u32, value: T) {
    (at as *mut T).write_unaligned(value);
}
#[inline(always)]
unsafe fn read<T>(at: u32) -> T {
    (at as *const T).read_unaligned()
}

// Paths

/// Whether the path can go to the kernel in registers. A path of over 64 bytes sends its pieces ahead. One so close to the
/// end of the memory that a whole piece cannot be read is left to JavaScript.
#[inline(always)]
unsafe fn send(at: u32, bytes: u32) -> bool {
    if bytes > PIECE {
        return send_long(at, bytes);
    }
    holds(at, PIECE)
}
#[inline(never)]
unsafe fn send_long(at: u32, bytes: u32) -> bool {
    if bytes > LONGEST_PATH || !holds(at, bytes.next_multiple_of(PIECE)) {
        return false;
    }
    for index in 0..bytes.div_ceil(PIECE) {
        asm!(
            "local.get {caller}",
            "local.get {index}",
            "local.get {at}", "v128.load 0:p2align=0",
            "local.get {at}", "v128.load 16:p2align=0",
            "local.get {at}", "v128.load 32:p2align=0",
            "local.get {at}", "v128.load 48:p2align=0",
            "call piece",
            caller = in(local) caller(), index = in(local) index, at = in(local) at + index * PIECE,
            options(nostack),
        );
    }
    true
}

// Files

struct Found {
    status: i32,
    /// Inode number, and type and mode above it.
    ids: u64,
    owner: u64,
    links: u64,
    size: f64,
    accessed: f64,
    modified: f64,
    changed: f64,
}
#[inline(always)]
unsafe fn find(directory: i32, flags: i32, path: u32, bytes: u32) -> Found {
    let (status, ids, owner, links): (i32, u64, u64, u64);
    let (size, accessed, modified, changed): (f64, f64, f64, f64);
    asm!(
        "local.get {caller}",
        "local.get {directory}",
        "local.get {follow}",
        "local.get {bytes}",
        "local.get {path}", "v128.load 0:p2align=0",
        "local.get {path}", "v128.load 16:p2align=0",
        "local.get {path}", "v128.load 32:p2align=0",
        "local.get {path}", "v128.load 48:p2align=0",
        "call stat",
        "local.set {changed}",
        "local.set {modified}",
        "local.set {accessed}",
        "local.set {size}",
        "local.set {links}",
        "local.set {owner}",
        "local.set {ids}",
        "local.set {status}",
        caller = in(local) caller(), directory = in(local) directory, follow = in(local) flags & FOLLOW, bytes = in(local) bytes, path = in(local) path,
        status = out(local) status, ids = out(local) ids, owner = out(local) owner, links = out(local) links,
        size = out(local) size, accessed = out(local) accessed, modified = out(local) modified, changed = out(local) changed,
        options(nostack),
    );
    Found { status, ids, owner, links, size, accessed, modified, changed }
}
const DEVICE: u64 = 1;
const BLOCK_BYTES: u64 = 512;
/// The fields of `filestat_ext` that are valid: mode, owner, blocks, and the device's number when there is one.
const HAS_MODE: u32 = 1;
const HAS_OWNER: u32 = 2;
const HAS_BLOCKS: u32 = 4;
const HAS_DEVICE: u32 = 16;
impl Found {
    #[inline(always)]
    unsafe fn write(&self, out: u32) {
        let mode = (self.ids >> 32) as u32;
        write(out, DEVICE);
        write(out + 8, self.ids & 0xffff_ffff);
        write(out + 16, (mode >> 16) as u64);
        write(out + 24, self.links & 0xffff_ffff);
        write(out + 32, whole(self.size));
        write(out + 40, nanoseconds(self.accessed));
        write(out + 48, nanoseconds(self.modified));
        write(out + 56, nanoseconds(self.changed));
    }
    #[inline(always)]
    unsafe fn write_more(&self, out: u32) {
        let number = (self.links >> 32) as u32;
        write(out + 64, HAS_MODE | HAS_OWNER | HAS_BLOCKS | if number != 0 { HAS_DEVICE } else { 0 });
        write(out + 68, (self.ids >> 32) as u32 & 0xffff);
        write(out + 72, self.owner);
        write(out + 80, whole(self.size).div_ceil(BLOCK_BYTES));
        write(out + 88, number as u64);
    }
}
/// The tables hold sizes and times as doubles that are never negative.
#[inline(always)]
fn whole(value: f64) -> u64 {
    unsafe { value.to_int_unchecked() }
}
/// From milliseconds with a fraction, rounded as `writeNs` in TypeScript does.
#[inline(always)]
fn nanoseconds(ms: f64) -> u64 {
    let full = whole(ms);
    full * 1_000_000 + whole((ms - full as f64) * 1e6)
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn path_filestat_get(directory: i32, flags: i32, path: u32, bytes: u32, out: u32) -> i32 {
    if !holds(out, 64) {
        return EFAULT;
    }
    if send(path, bytes) {
        let found = find(directory, flags, path, bytes);
        if found.status == 0 {
            found.write(out);
        }
        if found.status != NOT_HERE {
            return answer(-found.status);
        }
    }
    slow::path_filestat_get(directory, flags, path, bytes, out)
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn path_filestat_ext(directory: i32, flags: i32, path: u32, bytes: u32, out: u32, size: u32) -> i32 {
    if size != 96 {
        return EINVAL;
    }
    if !holds(out, size) {
        return EFAULT;
    }
    if send(path, bytes) {
        let found = find(directory, flags, path, bytes);
        if found.status == 0 {
            found.write(out);
            found.write_more(out);
        }
        if found.status != NOT_HERE {
            return answer(-found.status);
        }
    }
    slow::path_filestat_ext(directory, flags, path, bytes, out, size)
}

/// Preview 1 rights, of which only these two say something about the access.
const RIGHT_READ: u64 = 0x2;
const RIGHT_WRITE: u64 = 0x40;
/// A flag that libc adds, because a right to write does not always mean that somebody wants to.
const WRITE_INTENT: i32 = 32;
const READ: i32 = 1;
const WRITE: i32 = 2;
/// `path_open` has no mode. Nobody else may use what it makes.
const PRIVATE: i32 = 0o600;

/// The new descriptor, a negative errno, or `NOT_HERE`.
#[inline(always)]
unsafe fn open_path(directory: i32, follow: i32, path: u32, bytes: u32, flags: i32, rights: u64, fd_flags: i32, mode: i32) -> i32 {
    if !send(path, bytes) {
        return NOT_HERE;
    }
    let read = if rights & RIGHT_READ != 0 { READ } else { 0 };
    let write = if rights & RIGHT_WRITE != 0 || flags & WRITE_INTENT != 0 { WRITE } else { 0 };
    let how = read | write | (follow & FOLLOW) << 2 | fd_flags << 8;
    let result: i32;
    asm!(
        "local.get {caller}",
        "local.get {directory}",
        "local.get {flags}",
        "local.get {how}",
        "local.get {mode}",
        "local.get {bytes}",
        "local.get {path}", "v128.load 0:p2align=0",
        "local.get {path}", "v128.load 16:p2align=0",
        "local.get {path}", "v128.load 32:p2align=0",
        "local.get {path}", "v128.load 48:p2align=0",
        "call open",
        "local.set {result}",
        caller = in(local) caller(), directory = in(local) directory, flags = in(local) flags, how = in(local) how, mode = in(local) mode,
        bytes = in(local) bytes, path = in(local) path, result = out(local) result,
        options(nostack),
    );
    result
}
/// Tell the program its descriptor, or why there is none.
#[inline(always)]
unsafe fn opened(result: i32, out: u32) -> i32 {
    if result < 0 {
        return answer(-result);
    }
    write(out, result);
    answer(0)
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn path_open(directory: i32, follow: i32, path: u32, bytes: u32, flags: i32, rights: u64, inheriting: u64, fd_flags: i32, out: u32) -> i32 {
    let result = if holds(out, 4) { open_path(directory, follow, path, bytes, flags, rights, fd_flags, PRIVATE) } else { NOT_HERE };
    if result == NOT_HERE {
        return slow::path_open(directory, follow, path, bytes, flags, rights, inheriting, fd_flags, out);
    }
    opened(result, out)
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn path_open_mode(
    directory: i32, follow: i32, path: u32, bytes: u32, flags: i32, rights: u64, inheriting: u64, fd_flags: i32, mode: i32, out: u32,
) -> i32 {
    let result = if holds(out, 4) { open_path(directory, follow, path, bytes, flags, rights, fd_flags, mode) } else { NOT_HERE };
    if result == NOT_HERE {
        return slow::path_open_mode(directory, follow, path, bytes, flags, rights, inheriting, fd_flags, mode, out);
    }
    opened(result, out)
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn fd_close(fd: i32) -> i32 {
    let result = close(caller(), fd);
    if result == NOT_HERE { slow::fd_close(fd) } else { answer(-result) }
}
#[unsafe(export_name = "dup")]
pub unsafe extern "C" fn dup_lowest(fd: i32) -> i32 {
    let result = dup(caller(), fd, 0, 0, 0);
    if result == NOT_HERE { slow::dup(fd) } else { answer(result) }
}
const CLOEXEC: i32 = 1;
const EXACT: i32 = 2;
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fd_dup(fd: i32, target: i32, flags: i32) -> i32 {
    let result = dup(caller(), fd, target, flags & EXACT, flags & CLOEXEC);
    if result == NOT_HERE { slow::fd_dup(fd, target, flags) } else { answer(result) }
}

// Signals

/// A bit that libc adds when no handler may run. None does here.
const NO_DISPATCH: i32 = 0x100;
const READ_ONLY: i32 = -1;
const LAST_CHANGE: i32 = 2;
/// The kernel has signals 1 to 31, each at the bit of its number. A program's mask starts at bit 0.
const SIGNALS: u64 = 0x7fff_ffff;
const MASK_BYTES: u32 = 8;

#[unsafe(no_mangle)]
pub unsafe extern "C" fn signal_mask(how: i32, set: u32, old: u32) -> i32 {
    let change = if set == 0 { READ_ONLY } else { how & !NO_DISPATCH };
    let apart = set == 0 || old == 0 || set.abs_diff(old) >= MASK_BYTES;
    let known = set == 0 || (0..=LAST_CHANGE).contains(&change);
    if known && apart && holds(set, MASK_BYTES) && holds(old, MASK_BYTES) {
        let bits = if set == 0 { 0 } else { ((read::<u64>(set) & SIGNALS) << 1) as i32 };
        let before = mask(caller(), change, bits);
        if before >= 0 {
            if old != 0 {
                write(old, (before as u64) >> 1);
            }
            return answer(0);
        }
    }
    slow::signal_mask(how, set, old)
}
