//! Calls with a path: `path_open`, `path_open_mode` and `path_filestat_ext`.
use crate::program::{holds, send_path, write};
use crate::*;
use abi::Answer;
use abi::layout::{access, open, stat_has, wire};
use core::arch::{asm, global_asm};

global_asm!(
    ".functype stat (i32, i32, i32, i32, v128, v128, v128, v128) -> (i32, i64, i64, i64, i64, i64, i64, i64)",
    ".import_module stat, kernel",
    ".import_name stat, stat",
    ".functype open (i32, i32, i32, i32, i32, i32, v128, v128, v128, v128) -> (i32)",
    ".import_module open, kernel",
    ".import_name open, open",
);
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "wasi_snapshot_preview1.path_open"]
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
        #[link_name = "runtime_fs.path_open_mode"]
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
        #[link_name = "runtime_fs.path_filestat_ext"]
        pub fn path_filestat_ext(
            directory: i32,
            flags: i32,
            path: u32,
            bytes: u32,
            out: u32,
            size: u32,
        ) -> i32;
    }
}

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
#[unsafe(export_name = "runtime_fs.path_filestat_ext")]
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
#[unsafe(export_name = "wasi_snapshot_preview1.path_open")]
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
#[unsafe(export_name = "runtime_fs.path_open_mode")]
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
