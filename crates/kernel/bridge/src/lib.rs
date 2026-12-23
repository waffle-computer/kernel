//! The part of a system call that is beside the program. Each instance of a program has one of its own. It sees the program's
//! memory and nothing else: bytes go to the kernel's module in registers, or JavaScript puts them onto the Worker's stage there.
//! It never learns an address of the kernel.
//!
//! Every function has the signature of the import it stands in for. What the kernel answers with `NOT_HERE`, and anything
//! unusual, goes on to the import that was there before, as if this module did not exist.
#![no_std]
#![feature(asm_experimental_arch)]

use abi::Answer;
use abi::layout::{access, dup_flag, mask_change, open, stat_has, wire};
use core::arch::{asm, global_asm};

mod children;
mod program;
mod streams;
use program::{holds, read_long, send_path, write};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// `current` says who is calling: the process's row, and its Worker's number above that. The host sets it when a process enters
// the instance. A program gets functions from this module and never the global.
//
// `budget` is how many more calls the programs of this Worker may make before the next look at the clock, as the host counts
// them. The import that was there before looks at the clock, so the last call of each budget is its. `masks` is the same for
// changes of the signal mask, which the host counts apart.
global_asm!(
    ".globaltype current, i32",
    ".globl current",
    "current:",
    ".globaltype budget, i32",
    ".import_module budget, turns",
    ".import_name budget, budget",
    ".globaltype masks, i32",
    "masks:",
    ".functype stat (i32, i32, i32, i32, v128, v128, v128, v128) -> (i32, i64, i64, i64, i64, i64, i64, i64)",
    ".import_module stat, kernel",
    ".import_name stat, stat",
    ".functype put (i32, i32, v128, v128, v128, v128) -> ()",
    ".import_module put, kernel",
    ".import_name put, put",
    ".functype open (i32, i32, i32, i32, i32, i32, v128, v128, v128, v128) -> (i32)",
    ".import_module open, kernel",
    ".import_name open, open",
    ".functype take (i32, i32) -> (v128, v128, v128, v128)",
    ".import_module take, kernel",
    ".import_name take, take",
    ".functype wait (i32, i32, i32, i32) -> (i32, i32, i32)",
    ".import_module wait, kernel",
    ".import_name wait, wait",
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
/// The calls of the kernel's module that pass numbers only.
mod kernel {
    use abi::{Answer, Reply};
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub fn mask(caller: u32, change: i32, bits: i32) -> Reply;
        pub fn close(caller: u32, fd: i32) -> Answer;
        pub fn dup(caller: u32, fd: i32, target: i32, exact: i32, cloexec: i32) -> Answer;
        pub fn pipe(caller: u32, flags: i32) -> Answer;
        pub fn read(caller: u32, fd: i32, bytes: u32, how: u32) -> Reply;
        pub fn write(caller: u32, fd: i32, bytes: u32, how: u32) -> Reply;
        pub fn file_over(caller: u32);
        pub fn let_go(caller: u32) -> Answer;
        pub fn put_long(caller: u32, offset: u32, value: u64);
        pub fn take_long(caller: u32, offset: u32) -> u64;
    }
}
/// JavaScript copies many bytes at once faster than registers do. It does so while nobody has the lock.
mod stage {
    #[link(wasm_import_module = "stage")]
    unsafe extern "C" {
        pub fn fill(from: u32, offset: u32, bytes: u32);
        pub fn empty(offset: u32, to: u32, bytes: u32);
    }
}
/// What only JavaScript can do for a call.
mod host {
    #[link(wasm_import_module = "host")]
    unsafe extern "C" {
        /// Wait until the caller's wake word is no longer `seen`, and run the signal handlers that are due. 0 to make the call
        /// again, or the errno with which it ends. It does not return to a program that has ended.
        pub fn wait(seen: u32) -> i32;
        /// The same for a call that has done a part. It ends with that part when a handler has run, as on Linux.
        pub fn wait_for_rest(seen: u32) -> i32;
        pub fn wait_for_child(seen: u32) -> i32;
        /// Wait until the lock was free once, and repair what an earlier call left. It does not return to a Worker that was told
        /// to stop.
        pub fn wait_for_lock();
        /// The kernel's module cannot let go of the open file that this call kept.
        pub fn let_go();
        /// Nobody can read what the caller writes. The errno, once its handler has run.
        pub fn broken_pipe() -> i32;
        /// So many bytes of the write that is made next are out already.
        pub fn progress(bytes: u32);
    }
}
/// The imports as they were.
mod slow {
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        pub fn signal_mask(how: i32, set: u32, old: u32) -> i32;
        pub fn fd_close(fd: i32) -> i32;
        pub fn dup(fd: i32) -> i32;
        pub fn fd_dup(fd: i32, target: i32, flags: i32) -> i32;
        pub fn path_open(
            directory: i32,
            follow: i32,
            path: u32,
            bytes: u32,
            flags: i32,
            rights: u64,
            inheriting: u64,
            fd_flags: i32,
            out: u32,
        ) -> i32;
        pub fn path_open_mode(
            directory: i32,
            follow: i32,
            path: u32,
            bytes: u32,
            flags: i32,
            rights: u64,
            inheriting: u64,
            fd_flags: i32,
            mode: i32,
            out: u32,
        ) -> i32;
        pub fn path_filestat_ext(
            directory: i32,
            flags: i32,
            path: u32,
            bytes: u32,
            out: u32,
            size: u32,
        ) -> i32;
        pub fn fd_read(fd: i32, pieces: u32, count: u32, out: u32) -> i32;
        pub fn fd_write(fd: i32, pieces: u32, count: u32, out: u32) -> i32;
        pub fn pipe2(out: u32, flags: i32) -> i32;
        pub fn waitid(kind: i32, id: i32, options: i32, out: u32) -> i32;
    }
}

#[inline(always)]
fn caller() -> u32 {
    let value: u32;
    unsafe {
        asm!("global.get current", "local.set {}", out(local) value, options(pure, readonly, nostack))
    };
    value
}
macro_rules! global {
    ($get:ident $set:ident $name:literal) => {
        #[inline(always)]
        fn $get() -> i32 {
            let value: i32;
            unsafe { asm!(concat!("global.get ", $name), "local.set {}", out(local) value, options(readonly, nostack)) };
            value
        }
        #[inline(always)]
        fn $set(value: i32) {
            unsafe { asm!("local.get {}", concat!("global.set ", $name), in(local) value, options(nostack)) };
        }
    };
}
global!(budget set_budget "budget");
global!(masks set_masks "masks");
/// Whether the program may make a call here and go on without a look at the clock. A long path counts as several.
#[inline(always)]
fn has_turns(bytes: u32) -> bool {
    budget() > units(bytes)
}
#[inline(always)]
fn units(bytes: u32) -> i32 {
    1 + (bytes >> PATH_PER_CALL_BITS) as i32
}
const PATH_PER_CALL_BITS: u32 = 7;
/// 0 or an errno, as a program gets it.
#[inline(always)]
fn errno_of(answer: Answer) -> i32 {
    -answer.0
}
/// End a call that needed no JavaScript.
#[inline(always)]
fn answer(call: Call, result: i32, bytes: u32) -> i32 {
    taken(call);
    set_budget(budget() - units(bytes));
    result
}
/// The calls, by the numbers that a test counts them with.
#[derive(Clone, Copy)]
enum Call {
    Open = 0,
    OpenPrivately = 1,
    Close = 2,
    Dup = 3,
    DupTo = 4,
    Stat = 5,
    Mask = 6,
    Read = 7,
    Write = 8,
    Pipe = 9,
    Wait = 10,
}
/// Say whether a call needed JavaScript. Only in the build for tests.
#[cfg(feature = "checked")]
#[link(wasm_import_module = "test")]
unsafe extern "C" {
    fn tell(call: i32, needed: i32, path: u32, bytes: u32);
}
#[inline(always)]
fn taken(_call: Call) {
    #[cfg(feature = "checked")]
    unsafe {
        tell(_call as i32, 0, 0, 0)
    };
}
#[inline(always)]
fn missed(_call: Call, _path: u32, _bytes: u32) {
    #[cfg(feature = "checked")]
    unsafe {
        tell(_call as i32, 1, _path, _bytes)
    };
}
/// Makes a call of the kernel again for as long as it cannot get the lock.
macro_rules! once_free {
    ($call:expr) => {
        loop {
            let answer: Answer = $call;
            if answer != Answer::BUSY {
                break answer;
            }
            host::wait_for_lock();
        }
    };
}
pub(crate) use once_free;

// Files

struct Found {
    status: Answer,
    /// Inode number, and type and mode above it.
    ids: u64,
    owner: u64,
    links: u64,
    size: u64,
    /// In nanoseconds, as the two below.
    accessed: u64,
    modified: u64,
    changed: u64,
}
#[inline(always)]
unsafe fn find(directory: i32, flags: i32, path: u32, bytes: u32) -> Found {
    let (status, ids, owner, links): (i32, u64, u64, u64);
    let (size, accessed, modified, changed): (u64, u64, u64, u64);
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
        caller = in(local) caller(), directory = in(local) directory, follow = in(local) flags & wire::FOLLOW, bytes = in(local) bytes, path = in(local) path,
        status = out(local) status, ids = out(local) ids, owner = out(local) owner, links = out(local) links,
        size = out(local) size, accessed = out(local) accessed, modified = out(local) modified, changed = out(local) changed,
        options(nostack),
    );
    Found {
        status: Answer(status),
        ids,
        owner,
        links,
        size,
        accessed,
        modified,
        changed,
    }
}
const BLOCK_BYTES: u64 = 512;
/// The fields of `filestat_ext` that are valid.
const HAS: i32 = stat_has::MODE | stat_has::OWNER | stat_has::BLOCKS;
const STAT_BYTES: u32 = wire::STAT_BYTES as u32;
impl Found {
    #[inline(always)]
    unsafe fn write(&self, out: u32) {
        // The file system, the type and the permissions, from the top.
        let mode = (self.ids >> 32) as u32;
        write(out, (mode >> 24) as u64);
        write(out + 8, self.ids & 0xffff_ffff);
        write(out + 16, (mode >> 16 & 0xff) as u64);
        write(out + 24, self.links & 0xffff_ffff);
        write(out + 32, self.size);
        write(out + 40, self.accessed);
        write(out + 48, self.modified);
        write(out + 56, self.changed);
        write(out + 64, HAS);
        write(out + 68, mode & 0xffff);
        write(out + 72, self.owner);
        write(out + 80, self.size.div_ceil(BLOCK_BYTES));
        write(out + 88, 0u64);
    }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn path_filestat_ext(
    directory: i32,
    flags: i32,
    path: u32,
    bytes: u32,
    out: u32,
    size: u32,
) -> i32 {
    if size == STAT_BYTES && has_turns(bytes) && holds(out, STAT_BYTES) && send_path(path, bytes) {
        let found = find(directory, flags, path, bytes);
        if found.status == Answer::DONE {
            found.write(out);
        }
        if found.status != Answer::NOT_HERE {
            return answer(Call::Stat, errno_of(found.status), bytes);
        }
    }
    missed(Call::Stat, path, bytes);
    slow::path_filestat_ext(directory, flags, path, bytes, out, size)
}

/// Preview 1 rights, of which only these two say something about the access.
const RIGHT_READ: u64 = wire::RIGHT_READ as u64;
const RIGHT_WRITE: u64 = wire::RIGHT_WRITE as u64;
/// `path_open` has no mode. Nobody else may use what it makes.
const PRIVATE: i32 = 0o600;

/// The new descriptor, or what else the kernel answers. `BUSY` is over when it returns.
#[inline(always)]
unsafe fn open_path(
    directory: i32,
    follow: i32,
    path: u32,
    bytes: u32,
    flags: i32,
    rights: u64,
    fd_flags: i32,
    mode: i32,
) -> Answer {
    if !has_turns(bytes) || !holds(path, bytes) {
        return Answer::NOT_HERE;
    }
    let read = if rights & RIGHT_READ != 0 {
        access::READ
    } else {
        0
    };
    let write = if rights & RIGHT_WRITE != 0 || flags & open::WRITE_INTENT != 0 {
        access::WRITE
    } else {
        0
    };
    let how = read | write | (follow & wire::FOLLOW) << 2 | fd_flags << 8;
    once_free!({
        // A walk under the lock writes over the path, so it goes each time.
        if !send_path(path, bytes) {
            break Answer::NOT_HERE;
        }
        ask_to_open(directory, flags, how, mode, bytes, path)
    })
}
#[inline(always)]
unsafe fn ask_to_open(
    directory: i32,
    flags: i32,
    how: i32,
    mode: i32,
    bytes: u32,
    path: u32,
) -> Answer {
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
    Answer(result)
}
/// Tell the program its descriptor, or why there is none.
#[inline(always)]
unsafe fn opened(call: Call, result: Answer, bytes: u32, out: u32) -> i32 {
    if result.is_negative() {
        return answer(call, errno_of(result), bytes);
    }
    write(out, result.0);
    answer(call, 0, bytes)
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn path_open(
    directory: i32,
    follow: i32,
    path: u32,
    bytes: u32,
    flags: i32,
    rights: u64,
    inheriting: u64,
    fd_flags: i32,
    out: u32,
) -> i32 {
    let result = if holds(out, 4) {
        open_path(
            directory, follow, path, bytes, flags, rights, fd_flags, PRIVATE,
        )
    } else {
        Answer::NOT_HERE
    };
    if result == Answer::NOT_HERE {
        missed(Call::OpenPrivately, path, bytes);
        return slow::path_open(
            directory, follow, path, bytes, flags, rights, inheriting, fd_flags, out,
        );
    }
    opened(Call::OpenPrivately, result, bytes, out)
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn path_open_mode(
    directory: i32,
    follow: i32,
    path: u32,
    bytes: u32,
    flags: i32,
    rights: u64,
    inheriting: u64,
    fd_flags: i32,
    mode: i32,
    out: u32,
) -> i32 {
    let result = if holds(out, 4) {
        open_path(
            directory, follow, path, bytes, flags, rights, fd_flags, mode,
        )
    } else {
        Answer::NOT_HERE
    };
    if result == Answer::NOT_HERE {
        missed(Call::Open, path, bytes);
        return slow::path_open_mode(
            directory, follow, path, bytes, flags, rights, inheriting, fd_flags, mode, out,
        );
    }
    opened(Call::Open, result, bytes, out)
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn fd_close(fd: i32) -> i32 {
    let result = if has_turns(0) {
        once_free!(kernel::close(caller(), fd))
    } else {
        Answer::NOT_HERE
    };
    if result == Answer::NOT_HERE {
        missed(Call::Close, 0, 0);
        return slow::fd_close(fd);
    }
    answer(Call::Close, errno_of(result), 0)
}
#[unsafe(export_name = "dup")]
pub unsafe extern "C" fn dup_lowest(fd: i32) -> i32 {
    let result = if has_turns(0) {
        once_free!(kernel::dup(caller(), fd, 0, 0, 0))
    } else {
        Answer::NOT_HERE
    };
    if result == Answer::NOT_HERE {
        missed(Call::Dup, 0, 0);
        return slow::dup(fd);
    }
    answer(Call::Dup, result.0, 0)
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fd_dup(fd: i32, target: i32, flags: i32) -> i32 {
    let result = if has_turns(0) {
        once_free!(kernel::dup(
            caller(),
            fd,
            target,
            flags & dup_flag::EXACT,
            flags & dup_flag::CLOEXEC
        ))
    } else {
        Answer::NOT_HERE
    };
    if result == Answer::NOT_HERE {
        missed(Call::DupTo, 0, 0);
        return slow::fd_dup(fd, target, flags);
    }
    answer(Call::DupTo, result.0, 0)
}

// Signals

const READ_ONLY: i32 = -1;
/// The kernel has signals 1 to 31, each at the bit of its number, and at bit 0 the one that `pthread_cancel` sends. A program's
/// mask starts at bit 0 with signal 1.
const CANCEL_BIT: u32 = wire::LIBC_CANCEL as u32 - 1;
const MASK_BYTES: u32 = wire::MASK_BYTES as u32;
#[inline(always)]
fn from_program(set: u64) -> i32 {
    ((set as u32) << 1 | (set >> CANCEL_BIT) as u32 & 1) as i32
}
#[inline(always)]
fn for_program(blocked: u32) -> u64 {
    (blocked >> 1) as u64 | ((blocked & 1) as u64) << CANCEL_BIT
}
/// So many changes may pass before the program has to give way once.
const MASKS_A_TURN: i32 = 256;

#[unsafe(no_mangle)]
pub unsafe extern "C" fn signal_mask(how: i32, set: u32, old: u32) -> i32 {
    let change = if set == 0 {
        READ_ONLY
    } else {
        how & !wire::NO_DISPATCH
    };
    // libc sets that bit when no handler may run. None does here.
    let is_known = set == 0 || (mask_change::BLOCK..=mask_change::SET).contains(&change);
    let made = masks() + 1;
    set_masks(if made < MASKS_A_TURN { made } else { 0 });
    if made < MASKS_A_TURN && is_known && holds(set, MASK_BYTES) && holds(old, MASK_BYTES) {
        let bits = if set == 0 {
            0
        } else {
            from_program(read_long(set))
        };
        let before = kernel::mask(caller(), change, bits);
        if before.answer() == Answer::DONE {
            if old != 0 {
                write(old, for_program(before.value()));
            }
            taken(Call::Mask);
            return 0;
        }
    }
    missed(Call::Mask, 0, 0);
    slow::signal_mask(how, set, old)
}
