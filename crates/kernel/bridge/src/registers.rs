//! Calls of the kernel that have more in registers than Rust can pass or return: 64 bytes of the program in four vectors, or
//! several results.
use crate::program::{Path, Span};
use crate::turns::caller;
use abi::{Answer, REGISTERS, Reply};
use core::arch::{asm, global_asm};

global_asm!(
    ".functype put (i32, i32, v128, v128, v128, v128) -> ()",
    ".import_module put, kernel",
    ".import_name put, put",
    ".functype take (i32, i32) -> (v128, v128, v128, v128)",
    ".import_module take, kernel",
    ".import_name take, take",
    ".functype stat (i32, i32, i32, i32, v128, v128, v128, v128) -> (i32, i64, i64, i64, i64, i64, i64, i64)",
    ".import_module stat, kernel",
    ".import_name stat, stat",
    ".functype fstat (i32, i32) -> (i32, i64, i64, i64, i64, i64, i64, i64)",
    ".import_module fstat, kernel",
    ".import_name fstat, fstat",
    ".functype open (i32, i32, i32, i32, i32, i32, v128, v128, v128, v128) -> (i32)",
    ".import_module open, kernel",
    ".import_name open, open",
    ".functype watch_file (i32, i32, i32, i32, i32, v128, v128, v128, v128) -> (i32)",
    ".import_module watch_file, kernel",
    ".import_name watch_file, watch_file",
    ".functype mknod (i32, i32, i32, i32, v128, v128, v128, v128) -> (i32)",
    ".import_module mknod, kernel",
    ".import_name mknod, mknod",
    ".functype chdir (i32, i32, i32, i32, v128, v128, v128, v128) -> (i32)",
    ".import_module chdir, kernel",
    ".import_name chdir, chdir",
    ".functype remove (i32, i32, i32, i32, v128, v128, v128, v128) -> (i32)",
    ".import_module remove, kernel",
    ".import_name remove, remove",
    ".functype chmod (i32, i32, i32, i32, v128, v128, v128, v128) -> (i32)",
    ".import_module chmod, kernel",
    ".import_name chmod, chmod",
    ".functype access (i32, i32, i32, i32, v128, v128, v128, v128) -> (i32)",
    ".import_module access, kernel",
    ".import_name access, access",
    ".functype readlink (i32, i32, i32, i32, v128, v128, v128, v128) -> (i32)",
    ".import_module readlink, kernel",
    ".import_name readlink, readlink",
    ".functype statfs (i32, i32, i32, i32, v128, v128, v128, v128) -> (i32)",
    ".import_module statfs, kernel",
    ".import_name statfs, statfs",
    ".functype truncate_at (i32, i32, i64, i32, i32, v128, v128, v128, v128) -> (i32)",
    ".import_module truncate_at, kernel",
    ".import_name truncate_at, truncate_at",
    ".functype set_times_at (i32, i32, i32, i32, v128, v128, v128, v128, i32, i64, i64) -> (i32)",
    ".import_module set_times_at, kernel",
    ".import_name set_times_at, set_times_at",
    ".functype rename (i32, i32, i32, i32, i32, v128, v128, v128, v128, v128, v128, v128, v128) -> (i32)",
    ".import_module rename, kernel",
    ".import_name rename, rename",
    ".functype link (i32, i32, i32, i32, i32, i32, v128, v128, v128, v128, v128, v128, v128, v128) -> (i32)",
    ".import_module link, kernel",
    ".import_name link, link",
    ".functype symlink (i32, i32, i32, i32, i32, v128, v128, v128, v128, v128, v128, v128, v128) -> (i32)",
    ".import_module symlink, kernel",
    ".import_name symlink, symlink",
    ".functype wait (i32, i32, i32, i32) -> (i32, i32, i32, i32, i64)",
    ".import_module wait, kernel",
    ".import_name wait, wait",
    ".functype take_signal (i32, i32, i32) -> (i32, i32, i32, i32)",
    ".import_module take_signal, kernel",
    ".import_name take_signal, take_signal",
    ".functype prlimit (i32, i32, i32, i32, i64, i64) -> (i32, i64, i64)",
    ".import_module prlimit, kernel",
    ".import_name prlimit, prlimit",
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
// SAFETY: it is above, with this type.
unsafe extern "C" {
    /// # Safety
    ///
    /// The caller must ensure that the 64 bytes from `to` on are in the program's memory, and that the program has asked for them
    /// to be written.
    unsafe fn take_whole(caller: u32, offset: u32, to: u32);
}

/// 64 bytes of the program onto the stage.
#[inline(always)]
pub fn put_whole(offset: u32, from: Span) {
    // SAFETY: `place` says that these 64 bytes are in the memory. A load there needs no alignment. The call has the type that
    // is declared above, and leaves nothing on the operand stack.
    unsafe {
        asm!(
            "local.get {caller}",
            "local.get {offset}",
            "local.get {from}", "v128.load 0:p2align=0",
            "local.get {from}", "v128.load 16:p2align=0",
            "local.get {from}", "v128.load 32:p2align=0",
            "local.get {from}", "v128.load 48:p2align=0",
            "call put",
            caller = in(local) caller(), offset = in(local) offset, from = in(local) from.place(REGISTERS),
            options(nostack),
        )
    };
}
/// 64 bytes from the stage into the program.
#[inline(always)]
pub fn take_into(offset: u32, to: Span) {
    // SAFETY: `place` says that these 64 bytes are in the memory. A `Span` is made only of what the program has named.
    unsafe { take_whole(caller(), offset, to.place(REGISTERS)) };
}

/// What the kernel knows of a file.
pub struct Found {
    /// The inode's number, and the volume, the type and the permissions above it.
    pub ids: u64,
    pub owner: u64,
    /// How many names it has. Above that the number of a device, or how many pages of a file there are.
    pub links: u64,
    pub size: u64,
    /// In nanoseconds, as the two below.
    pub accessed: u64,
    pub modified: u64,
    pub changed: u64,
}
/// The results of `stat` and `fstat`, from the operand stack.
macro_rules! take_found {
    () => {
        concat!(
            "local.set {changed}\nlocal.set {modified}\nlocal.set {accessed}\nlocal.set {size}\n",
            "local.set {links}\nlocal.set {owner}\nlocal.set {ids}\nlocal.set {answer}",
        )
    };
}
/// The fields mean nothing when the answer is an error.
#[inline(always)]
pub fn stat(directory: i32, follow: i32, path: Path) -> (Answer, Found) {
    let (answer, ids, owner, links): (i32, u64, u64, u64);
    let (size, accessed, modified, changed): (u64, u64, u64, u64);
    // SAFETY: a `Path` has 64 bytes in the memory. The call has the type that is declared above, and this takes all of its results
    // from the operand stack.
    unsafe {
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
            take_found!(),
            caller = in(local) caller(), directory = in(local) directory, follow = in(local) follow,
            bytes = in(local) path.bytes(), path = in(local) path.start(),
            answer = out(local) answer, ids = out(local) ids, owner = out(local) owner, links = out(local) links,
            size = out(local) size, accessed = out(local) accessed, modified = out(local) modified, changed = out(local) changed,
            options(nostack),
        )
    };
    (
        Answer::from_number(answer),
        Found {
            ids,
            owner,
            links,
            size,
            accessed,
            modified,
            changed,
        },
    )
}
/// The same for an open file.
#[inline(always)]
pub fn fstat(fd: i32) -> (Answer, Found) {
    let (answer, ids, owner, links): (i32, u64, u64, u64);
    let (size, accessed, modified, changed): (u64, u64, u64, u64);
    // SAFETY: the call takes numbers and has the type that is declared above. This takes all of its results from the operand
    // stack.
    unsafe {
        asm!(
            "local.get {caller}",
            "local.get {fd}",
            "call fstat",
            take_found!(),
            caller = in(local) caller(), fd = in(local) fd,
            answer = out(local) answer, ids = out(local) ids, owner = out(local) owner, links = out(local) links,
            size = out(local) size, accessed = out(local) accessed, modified = out(local) modified, changed = out(local) changed,
            options(nostack),
        )
    };
    let found = Found {
        ids,
        owner,
        links,
        size,
        accessed,
        modified,
        changed,
    };
    (Answer::from_number(answer), found)
}
/// `how` as the kernel's `open` has it.
#[inline(always)]
pub fn open(directory: i32, flags: i32, how: i32, mode: i32, path: Path) -> Answer {
    let answer: i32;
    // SAFETY: as in `stat`.
    unsafe {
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
            "local.set {answer}",
            caller = in(local) caller(), directory = in(local) directory, flags = in(local) flags, how = in(local) how,
            mode = in(local) mode, bytes = in(local) path.bytes(), path = in(local) path.start(), answer = out(local) answer,
            options(nostack),
        )
    };
    Answer::from_number(answer)
}
/// The 64 bytes at the start of a `Path`, onto the operand stack.
macro_rules! head_of {
    ($path:literal) => {
        concat!(
            "local.get {",
            $path,
            "}\nv128.load 0:p2align=0\n",
            "local.get {",
            $path,
            "}\nv128.load 16:p2align=0\n",
            "local.get {",
            $path,
            "}\nv128.load 32:p2align=0\n",
            "local.get {",
            $path,
            "}\nv128.load 48:p2align=0",
        )
    };
}
/// Calls with one path that take a number besides.
macro_rules! with_path {
    ($(#[$doc:meta] $name:ident;)+) => {$(
        #[$doc]
        #[inline(always)]
        pub fn $name(directory: i32, number: i32, path: Path) -> Answer {
            let answer: i32;
            // SAFETY: as in `stat`.
            unsafe {
                asm!(
                    "local.get {caller}", "local.get {directory}", "local.get {number}", "local.get {bytes}",
                    head_of!("path"),
                    concat!("call ", stringify!($name)),
                    "local.set {answer}",
                    caller = in(local) caller(), directory = in(local) directory, number = in(local) number,
                    bytes = in(local) path.bytes(), path = in(local) path.start(), answer = out(local) answer,
                    options(nostack),
                )
            };
            Answer::from_number(answer)
        }
    )+};
}
with_path! {
    /// The number is the mode, with `MAKE_FIFO` for a FIFO instead of a directory.
    mknod;
    /// The number says whether it is a directory.
    remove;
    /// The number is the mode.
    chmod;
    /// The number is as the kernel's `access` has it.
    access;
    /// The number means nothing.
    readlink;
    /// The number says whether to follow a link at the end.
    statfs;
    /// Neither number means anything.
    chdir;
}
/// `fd` is a descriptor of `inotify`. Answers the number of the watch.
#[inline(always)]
pub fn watch_file(directory: i32, fd: i32, mask: i32, path: Path) -> Answer {
    let answer: i32;
    // SAFETY: as in `stat`.
    unsafe {
        asm!(
            "local.get {caller}", "local.get {directory}", "local.get {fd}", "local.get {mask}",
            "local.get {bytes}",
            head_of!("path"),
            "call watch_file",
            "local.set {answer}",
            caller = in(local) caller(), directory = in(local) directory, fd = in(local) fd, mask = in(local) mask,
            bytes = in(local) path.bytes(), path = in(local) path.start(), answer = out(local) answer,
            options(nostack),
        )
    };
    Answer::from_number(answer)
}
/// `is_later` says that a step before this one has left something to cut.
#[inline(always)]
pub fn truncate_at(directory: i32, size: i64, is_later: bool, path: Path) -> Answer {
    let answer: i32;
    // SAFETY: as in `stat`.
    unsafe {
        asm!(
            "local.get {caller}", "local.get {directory}", "local.get {size}", "local.get {is_later}",
            "local.get {bytes}",
            head_of!("path"),
            "call truncate_at",
            "local.set {answer}",
            caller = in(local) caller(), directory = in(local) directory, size = in(local) size,
            is_later = in(local) is_later as i32, bytes = in(local) path.bytes(), path = in(local) path.start(),
            answer = out(local) answer,
            options(nostack),
        )
    };
    Answer::from_number(answer)
}
/// `which` has bits of `layout::set_time`.
#[inline(always)]
pub fn set_times_at(
    directory: i32,
    follow: i32,
    path: Path,
    which: i32,
    accessed: i64,
    modified: i64,
) -> Answer {
    let answer: i32;
    // SAFETY: as in `stat`.
    unsafe {
        asm!(
            "local.get {caller}", "local.get {directory}", "local.get {follow}", "local.get {bytes}",
            head_of!("path"),
            "local.get {which}", "local.get {accessed}", "local.get {modified}",
            "call set_times_at",
            "local.set {answer}",
            caller = in(local) caller(), directory = in(local) directory, follow = in(local) follow,
            bytes = in(local) path.bytes(), path = in(local) path.start(), which = in(local) which,
            accessed = in(local) accessed, modified = in(local) modified, answer = out(local) answer,
            options(nostack),
        )
    };
    Answer::from_number(answer)
}
/// Calls with two paths, each with the directory where it starts.
macro_rules! with_two_paths {
    ($($name:ident($($how:ident)?))+) => {$(
        #[inline(always)]
        pub fn $name($($how: i32,)? from: i32, path: Path, to: i32, other: Path) -> Answer {
            let answer: i32;
            // SAFETY: as in `stat`, for both of them.
            unsafe {
                asm!(
                    "local.get {caller}",
                    $(concat!("local.get {", stringify!($how), "}"),)?
                    "local.get {from}", "local.get {bytes}", "local.get {to}", "local.get {other_bytes}",
                    head_of!("path"),
                    head_of!("other"),
                    concat!("call ", stringify!($name)),
                    "local.set {answer}",
                    caller = in(local) caller(), $($how = in(local) $how,)? from = in(local) from, bytes = in(local) path.bytes(),
                    to = in(local) to, other_bytes = in(local) other.bytes(),
                    path = in(local) path.start(), other = in(local) other.start(), answer = out(local) answer,
                    options(nostack),
                )
            };
            Answer::from_number(answer)
        }
    )+};
}
with_two_paths! { rename() link(follow) symlink() }
/// The child's number or 0, status, real uid and time in hundredths of a millisecond. `how` as for the kernel's `wait`.
#[inline(always)]
pub fn wait(kind: i32, id: i32, how: i32) -> (Reply, i32, u32, u64) {
    let (answer, pid, status, uid, time): (i32, u32, i32, u32, u64);
    // SAFETY: the call takes numbers and has the type that is declared above. This takes its results from the operand stack.
    unsafe {
        asm!(
            "local.get {caller}", "local.get {kind}", "local.get {id}", "local.get {how}",
            "call wait",
            "local.set {time}", "local.set {uid}", "local.set {status}", "local.set {pid}", "local.set {answer}",
            caller = in(local) caller(), kind = in(local) kind, id = in(local) id, how = in(local) how,
            time = out(local) time, uid = out(local) uid, status = out(local) status,
            pid = out(local) pid, answer = out(local) answer,
            options(nostack),
        )
    };
    (
        Reply::with(Answer::from_number(answer), pid),
        status,
        uid,
        time,
    )
}
/// What the limit was, the soft one and the hard one. They mean nothing when the answer is an error. `to` is what it becomes, if it
/// is to change.
#[inline(always)]
pub fn prlimit(pid: i32, resource: i32, to: Option<(u64, u64)>) -> (Answer, u64, u64) {
    let (soft, hard) = to.unwrap_or((0, 0));
    let changes = i32::from(to.is_some());
    let answer: i32;
    let (was_soft, was_hard): (u64, u64);
    // SAFETY: the call takes numbers and has the type that is declared above. This takes its results from the operand stack.
    unsafe {
        asm!(
            "local.get {caller}", "local.get {pid}", "local.get {resource}", "local.get {changes}",
            "local.get {soft}", "local.get {hard}",
            "call prlimit",
            "local.set {was_hard}", "local.set {was_soft}", "local.set {answer}",
            caller = in(local) caller(), pid = in(local) pid, resource = in(local) resource, changes = in(local) changes,
            soft = in(local) soft, hard = in(local) hard,
            was_hard = out(local) was_hard, was_soft = out(local) was_soft, answer = out(local) answer,
            options(nostack),
        )
    };
    (Answer::from_number(answer), was_soft, was_hard)
}
/// A signal as `claim_signal` tells it, then the process that sent it, or 0, and what became of that child. `how` is in the bits
/// of `layout::step`.
#[inline(always)]
pub fn take_signal(signals: u32, how: u32) -> (Reply, u32, i32) {
    let (answer, claimed, sender, status): (i32, u32, u32, i32);
    // SAFETY: the call takes numbers and has the type that is declared above. This takes its results from the operand stack.
    unsafe {
        asm!(
            "local.get {caller}", "local.get {signals}", "local.get {how}",
            "call take_signal",
            "local.set {status}", "local.set {sender}", "local.set {claimed}", "local.set {answer}",
            caller = in(local) caller(), signals = in(local) signals, how = in(local) how,
            status = out(local) status, sender = out(local) sender, claimed = out(local) claimed, answer = out(local) answer,
            options(nostack),
        )
    };
    (
        Reply::with(Answer::from_number(answer), claimed),
        sender,
        status,
    )
}
