//! Calls with a path: `path_open`, `path_open_mode` and `path_filestat_ext`.
use crate::attributes::told_of_path;
use crate::fifos;
use crate::homes::Reached;
use crate::onward::{Led, through};
use crate::program::{Path, Span};
use crate::registers::{self, Found};
use crate::starts::Starts;
use crate::turns::{Call, Done, finish, turns};
use crate::{Here, again, errno_of, homes};
use abi::layout::{Errno, FileType, access, open, open_how, stat_has, store, wire};
use abi::makes_directory;

/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "wasi_snapshot_preview1.path_open"]
        pub safe fn path_open(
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
        pub safe fn path_open_mode(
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
        pub safe fn path_filestat_ext(
            directory: i32,
            flags: i32,
            path: u32,
            bytes: u32,
            out: u32,
            size: u32,
        ) -> i32;
    }
}

const STAT_BYTES: u32 = wire::STAT_BYTES as u32;
#[unsafe(export_name = "runtime_fs.path_filestat_ext")]
pub extern "C" fn path_filestat_ext(
    directory: i32,
    flags: i32,
    path: u32,
    bytes: u32,
    out: u32,
    size: u32,
) -> Done {
    if size != STAT_BYTES {
        turns(bytes);
        return finish(Call::Stat, bytes, Errno::EINVAL as i32);
    }
    through(
        Call::Stat,
        path,
        bytes,
        0,
        |led, path| told_of_path::<STAT_BYTES>(led, directory, flags, path, out),
        || slow::path_filestat_ext(directory, flags, path, bytes, out, size),
    )
}
/// The first `BYTES` bytes of the fields of `filestat_ext`. Preview 1 has the first 64.
#[inline(always)]
pub fn tell<const BYTES: u32>(out: Span, found: &Found) {
    /// Those that are valid for every file.
    const HAS: i32 = stat_has::MODE | stat_has::OWNER | stat_has::BLOCKS;
    const BLOCK_BYTES: u64 = 512;
    const PAGE: u64 = store::PAGE_BYTES as u64;
    const LOW: u64 = u32::MAX as u64;
    // The file system, the type and the permissions, from the top.
    let mode = (found.ids >> u32::BITS) as u32;
    let kind = mode >> 16 & 0xff;
    let device_or_pages = found.links >> u32::BITS;
    let only_of = |wanted: FileType| {
        if kind == wanted as u32 {
            device_or_pages
        } else {
            0
        }
    };
    let device = only_of(FileType::Char);
    // Preview 1 has no number for a FIFO, so one has a flag instead.
    let is_fifo = kind == FileType::Fifo as u32;
    let shown = if is_fifo {
        FileType::Unknown as u32
    } else {
        kind
    };
    let of_fifo = if is_fifo { stat_has::FIFO } else { 0 };
    let of_device = if device != 0 { stat_has::RDEV } else { 0 };
    out.put_long::<0>((mode >> 24) as u64);
    out.put_long::<8>(found.ids & LOW);
    out.put_long::<16>(shown as u64);
    out.put_long::<24>(found.links & LOW);
    out.put_long::<32>(found.size);
    out.put_long::<40>(found.accessed);
    out.put_long::<48>(found.modified);
    out.put_long::<56>(found.changed);
    if BYTES < STAT_BYTES {
        return;
    }
    let blocks = only_of(FileType::File) * (PAGE / BLOCK_BYTES);
    out.put_word::<64>((HAS | of_fifo | of_device) as u32);
    out.put_word::<68>(mode & 0xffff);
    out.put_long::<72>(found.owner);
    out.put_long::<80>(blocks);
    out.put_long::<88>(device);
}

/// `path_open` has no mode. Nobody else may use what it makes.
const PRIVATE: i32 = 0o600;

/// What a program asks to open, and where it wants the descriptor.
struct Wanted {
    directory: i32,
    follow: i32,
    path: u32,
    bytes: u32,
    flags: i32,
    rights: u64,
    fd_flags: i32,
    mode: i32,
    out: u32,
}
impl Wanted {
    /// The bits of `layout::open_how`.
    #[inline(always)]
    fn how(&self) -> i32 {
        // Go and Zig ask only for the second one when they want to list a directory.
        const TO_READ: i32 = wire::RIGHT_READ | wire::RIGHT_READDIR;
        let reads = self.rights & TO_READ as u64 != 0;
        let writes =
            self.rights & wire::RIGHT_WRITE as u64 != 0 || self.flags & open::WRITE_INTENT != 0;
        let read = if reads { access::READ } else { 0 };
        let write = if writes { access::WRITE } else { 0 };
        let follows = self.follow & wire::FOLLOW != 0;
        let follow = if follows { open_how::FOLLOW } else { 0 };
        read | write | follow | self.fd_flags << open_how::FD_FLAGS_SHIFT
    }
    /// `HAS_MODE` gives each of the two calls a copy of its own, also of the closures. What both would share becomes a function, and that
    /// needs a stack for what it borrows.
    #[inline(always)]
    fn through<const HAS_MODE: bool>(&self, call: Call, there: impl Fn() -> i32) -> Done {
        let refuse = |errno: Errno| {
            turns(self.bytes);
            finish(call, self.bytes, errno as i32)
        };
        let Some(out) = Span::of(self.out, size_of::<u32>() as u32) else {
            return refuse(Errno::EFAULT);
        };
        // Linux looks at the flags before it looks for the path.
        if makes_directory(self.flags) {
            return refuse(Errno::EINVAL);
        }
        let reached = Reached::nothing();
        let here = |led, path| {
            self.open::<HAS_MODE>(led, &reached, path, out)
                .map(errno_of)
        };
        through(call, self.path, self.bytes, 0, here, there)
    }
    #[inline(always)]
    fn open<const HAS_MODE: bool>(
        &self,
        mut led: Led,
        reached: &Reached,
        path: Path,
        out: Span,
    ) -> Here<()> {
        let how = self.how();
        let mut starts = Starts::at(self.directory);
        loop {
            let opened = match again::done_before() {
                Some(opened) => Ok(opened),
                None => starts.find_to_change(|directory, _| {
                    homes::changing_at(&mut led, reached, path, |path| {
                        registers::open(directory, self.flags, how, self.mode, path)
                    })
                    .result()
                })?,
            };
            let whole = match opened {
                Ok(opened) => fifos::whole(opened, &mut starts),
                Err(failure) => return Some(Err(failure)),
            };
            if let Some(opened) = whole {
                return Some(opened.map(|fd| out.put_word::<0>(fd)));
            }
        }
    }
}
#[unsafe(export_name = "wasi_snapshot_preview1.path_open")]
pub extern "C" fn path_open(
    directory: i32,
    follow: i32,
    path: u32,
    bytes: u32,
    flags: i32,
    rights: u64,
    inheriting: u64,
    fd_flags: i32,
    out: u32,
) -> Done {
    let wanted = Wanted {
        directory,
        follow,
        path,
        bytes,
        flags,
        rights,
        fd_flags,
        mode: PRIVATE,
        out,
    };
    wanted.through::<false>(Call::OpenPrivately, || {
        slow::path_open(
            directory, follow, path, bytes, flags, rights, inheriting, fd_flags, out,
        )
    })
}
#[unsafe(export_name = "runtime_fs.path_open_mode")]
pub extern "C" fn path_open_mode(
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
) -> Done {
    let wanted = Wanted {
        directory,
        follow,
        path,
        bytes,
        flags,
        rights,
        fd_flags,
        mode,
        out,
    };
    wanted.through::<true>(Call::Open, || {
        slow::path_open_mode(
            directory, follow, path, bytes, flags, rights, inheriting, fd_flags, mode, out,
        )
    })
}
