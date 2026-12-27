//! What a program asks about its descriptors, and what `fcntl` changes. Also `umask`, which only new files ask for.
use crate::calls::{AT_CWD, Behind, Caller, begin};
use crate::ends::put_descriptor;
use crate::proc;
use abi::fdstat::FdStat;
use abi::layout::{Errno, FileKind, FileType, access, fd_flag, open_flag, wire};
use abi::{Answer, Refusal};
use ground::ids::{Fd, Node};
use ground::lock::{self, Locked, Outside};
use ground::tables::files::{Descriptor, File};

/// `fcntl(F_GETFD)`: whether `exec` closes it.
#[unsafe(no_mangle)]
pub extern "C" fn closes_with_exec(caller: u32, fd: i32) -> Answer {
    // One look without the lock is enough: a number that is in use leads to a file at every moment, also while `dup2` puts another
    // one there.
    Caller::of(caller)
        .descriptor(fd)
        .map(Descriptor::closes_with_exec)
        .ok_or(Refusal::Errno(Errno::EBADF))
        .into()
}
/// Whether the host has opened it. `EBADF` for anything else, as Preview 1 has it.
#[unsafe(no_mangle)]
pub extern "C" fn is_of_host(caller: u32, fd: i32) -> Answer {
    // As for the one above.
    match Caller::of(caller).descriptor(fd) {
        Some(descriptor) if descriptor.is_of_host() => Ok(()),
        _ => Err(Refusal::Errno(Errno::EBADF)),
    }
    .into()
}
/// `posix_fadvise`, which only looks at what it is told. As on Linux a pipe has no places, and `O_PATH` opens nothing.
#[unsafe(no_mangle)]
pub extern "C" fn advise(caller: u32, fd: i32, length: i64, advice: u32) -> Answer {
    /// `POSIX_FADV_NOREUSE`.
    const LAST: u32 = 5;
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |_| {
        let file = me.file(fd)?;
        match Behind::of(file.kind().get()) {
            Behind::Pipe(_) | Behind::Fifo => Err(Errno::ESPIPE.into()),
            _ if length < 0 || advice > LAST => Err(Errno::EINVAL.into()),
            _ => Ok::<_, Refusal>(()),
        }
    })
    .into()
}
/// `fcntl(F_SETFD)`
#[unsafe(no_mangle)]
pub extern "C" fn close_with_exec(caller: u32, fd: i32, closes: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    let place = Fd::from_program(fd).map(|fd| me.place(fd));
    lock::with(&mut outside, me.worker, |locked| {
        let place = place.ok_or(Errno::EBADF)?;
        let descriptor = place.get().ok_or(Errno::EBADF)?;
        if !descriptor.is_of_host() {
            locked.set(place, Some(Descriptor::new(descriptor.file(), closes != 0)));
        }
        Ok::<_, Refusal>(())
    })
    .into()
}

/// What `fcntl(F_GETFL)` and `isatty` ask.
#[unsafe(no_mangle)]
pub extern "C" fn fdstat(caller: u32, fd: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    if fd == AT_CWD {
        // libc asks for the rights of the current directory before it opens a relative path.
        return Ok::<_, Refusal>(FdStat {
            kind: wire::FT_DIR,
            flags: 0,
            access: access::READ | access::WRITE,
            has_position: true,
        })
        .into();
    }
    // Another thread may close it, and then somebody else gets the rows that this reads.
    if me.has_threads() {
        return lock::with(&mut outside, me.worker, |_| fdstat_of(me, fd)).into();
    }
    fdstat_of(me, fd).into()
}
#[inline(always)]
fn fdstat_of(me: Caller, fd: i32) -> Result<FdStat, Refusal> {
    let file = me.descriptor(fd).ok_or(Errno::EBADF)?.file().row();
    let kind = file.kind().get();
    let behind = Behind::of(kind);
    let has_position = matches!(behind, Behind::Store | Behind::Folder);
    let kind = match behind {
        Behind::Store => type_of_stored(file)?,
        // The host has said so when the file was opened.
        Behind::Folder => file.in_folder().get().kind(),
        _ => type_of(kind.ok_or(Refusal::NotHere)?)?,
    };
    let flags = file.flags().get();
    Ok(FdStat {
        kind,
        flags: flags.flags(),
        access: flags.access(),
        has_position,
    })
}
#[inline(always)]
fn type_of_stored(file: &File) -> Result<i32, Refusal> {
    let handle = file.handle().get().ok_or(Refusal::NotHere)?;
    let kind = match handle.row().node().get().ok_or(Refusal::NotHere)? {
        Node::Stored(inode) => inode.row().mode().get().kind(),
        Node::Computed(file) => proc::kind(file),
    };
    match kind {
        // Preview 1 has no number for a FIFO.
        Some(FileType::Fifo) => Ok(wire::FT_UNKNOWN),
        Some(kind) => Ok(kind as i32),
        None => Err(Refusal::NotHere),
    }
}
/// Of a file that has no handle of the store.
#[inline(always)]
fn type_of(kind: FileKind) -> Result<i32, Refusal> {
    Ok(match kind {
        FileKind::Terminal | FileKind::Tty | FileKind::Master => wire::FT_CHAR,
        FileKind::Socket => wire::FT_SOCKET,
        FileKind::Free
        | FileKind::Regular
        | FileKind::Directory
        | FileKind::Device
        | FileKind::Image
        | FileKind::Computed
        | FileKind::PipeRead
        | FileKind::PipeWrite
        | FileKind::Event
        | FileKind::Timer
        | FileKind::Signal
        | FileKind::Epoll
        | FileKind::Fifo
        | FileKind::Inotify
        | FileKind::Process
        | FileKind::Folder => wire::FT_UNKNOWN,
    })
}
/// `fcntl(F_SETFL)`. Everybody who shares the open file has the new flags.
#[unsafe(no_mangle)]
pub extern "C" fn set_flags(caller: u32, fd: i32, flags: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let file = me.descriptor(fd).ok_or(Errno::EBADF)?.file().row();
        set_flags_of(locked, file, flags & wire::CHANGEABLE_FLAGS)
    })
    .into()
}
#[inline(always)]
fn set_flags_of(me: Locked, file: &File, flags: i32) -> Result<(), Refusal> {
    let behind = Behind::of(file.kind().get());
    // The computer has to know them first.
    if matches!(behind, Behind::Folder) {
        return Err(Refusal::Outside);
    }
    // The store looks there when it writes.
    if matches!(behind, Behind::Store) {
        let handle = file.handle().get().ok_or(Refusal::NotHere)?.row();
        let others = handle.flags().get() & !open_flag::APPEND;
        let appends = flags & fd_flag::APPEND != 0;
        let append = if appends { open_flag::APPEND } else { 0 };
        me.set(handle.flags(), others | append);
    }
    change_flags(me, file, flags);
    Ok(())
}
/// Those of them that a program can change.
#[inline(always)]
pub fn change_flags(me: Locked, file: &File, flags: i32) {
    let old = file.flags().get();
    let kept = old.flags() & !wire::CHANGEABLE_FLAGS;
    me.set(
        file.flags(),
        old.with(kept | flags & wire::CHANGEABLE_FLAGS),
    );
}

/// Puts the open file at another number, and closes what is there.
#[unsafe(no_mangle)]
pub extern "C" fn renumber(caller: u32, from: i32, to: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    move_to(&mut outside, me, from, to).into()
}
#[inline(always)]
fn move_to(outside: &mut Outside, me: Caller, from: i32, to: i32) -> Result<(), Refusal> {
    let place = |fd| Fd::from_program(fd).map(|fd| me.place(fd));
    let from = place(from).ok_or(Errno::EBADF)?;
    let to = place(to).ok_or(Errno::EBADF)?;
    lock::with(outside, me.worker, |locked| {
        let moved = from.get().ok_or(Errno::EBADF)?;
        if to.is(None) {
            return Err(Errno::EBADF.into());
        }
        if core::ptr::eq(from, to) {
            return Ok(());
        }
        let moved = Descriptor::new(moved.file(), moved.closes_with_exec());
        put_descriptor(locked, me.process, to, Some(moved));
        // The file has two holders now, so this closes nothing.
        put_descriptor(locked, me.process, from, None);
        Ok(())
    })
}

/// What new files are not allowed. Answers what it was before.
#[unsafe(no_mangle)]
pub extern "C" fn umask(caller: u32, mask: u32) -> Answer {
    /// Linux drops the other bits.
    const KEPT: u32 = 0o777;
    let (me, mut outside) = begin(caller);
    let word = me.process.umask();
    lock::with(&mut outside, me.worker, |locked| {
        let old = word.get();
        locked.set(word, mask & KEPT);
        Ok::<_, Refusal>(Umask(old))
    })
    .into()
}
#[derive(Clone, Copy)]
struct Umask(u32);
impl abi::Small for Umask {
    #[inline(always)]
    fn small(self) -> u32 {
        self.0
    }
}
