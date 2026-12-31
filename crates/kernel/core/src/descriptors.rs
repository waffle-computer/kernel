//! What a program asks about its descriptors, and what `fcntl` changes. Also `umask`, which only new files ask for.
use crate::calls::{
    AFTER_THE_USUAL, ANOTHER_BY_NOW, AT_CWD, Behind, Caller, begin, handle_of, kind_of, node_at,
};
use crate::ends::put_descriptor;
use crate::proc;
use abi::fdstat::FdStat;
use abi::layout::{Errno, FileKind, FileType, access, fd_flag, open_flag, wire};
use abi::{Answer, Refusal};
use ground::Place;
use ground::ids::{Fd, HandleId, Node};
use ground::lock::{self, Locked, Outside, Quiet};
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
/// Whether the host has opened it. Libraries ask for one number after the other and stop at `EBADF`, so a descriptor of the program
/// has that answer only when nothing of the host comes after it. They begin after the usual three, which always have it.
#[unsafe(no_mangle)]
pub extern "C" fn is_of_host(caller: u32, fd: i32) -> Answer {
    // As for the one above.
    let me = Caller::of(caller);
    match me.descriptor(fd) {
        Some(descriptor) if descriptor.is_of_host() => Ok(true),
        Some(_) if is_before_one_of_host(me, fd as u32) => Ok(false),
        _ => Err(Refusal::Errno(Errno::EBADF)),
    }
    .into()
}
#[inline(always)]
fn is_before_one_of_host(me: Caller, fd: u32) -> bool {
    fd >= AFTER_THE_USUAL && me.has_of_host(fd + 1..me.process.fd_high().get())
}
/// `posix_fadvise`, which only looks at what it is told. As on Linux a pipe has no places, and `O_PATH` opens nothing.
#[unsafe(no_mangle)]
pub extern "C" fn advise(caller: u32, fd: i32, length: i64, advice: u32) -> Answer {
    /// `POSIX_FADV_NOREUSE`.
    const LAST: u32 = 5;
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let file = me.file(fd)?;
        match Behind::of(Some(file.open_kind(locked.quiet()))) {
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
    if me.is_alone() {
        match fdstat_of(None, me, fd) {
            Err(ANOTHER_BY_NOW) => {}
            told => return told.into(),
        }
    }
    lock::with(&mut outside, me.worker, |locked| {
        fdstat_of(Some(locked.quiet()), me, fd)
    })
    .into()
}
#[inline(always)]
fn fdstat_of(quiet: Option<Quiet>, me: Caller, fd: i32) -> Result<FdStat, Refusal> {
    let file = me.descriptor(fd).ok_or(Errno::EBADF)?.file().row();
    let kind = kind_of(quiet, file)?;
    let behind = Behind::of(Some(kind));
    let has_position = matches!(behind, Behind::Store | Behind::Folder);
    let kind = match behind {
        Behind::Store => type_of_stored(quiet, file)?,
        // The host has said so when the file was opened.
        Behind::Folder => file.in_folder().get().kind(),
        _ => type_of(kind),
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
fn type_of_stored(quiet: Option<Quiet>, file: &File) -> Result<i32, Refusal> {
    let handle = handle_of(quiet, file)?;
    let kind = match node_at(quiet, handle)? {
        Node::Stored(inode) => inode.row().mode().get().kind(),
        Node::Computed(file) => proc::kind(file),
    };
    let Some(kind) = kind else {
        return Err(unknown_type(quiet, handle));
    };
    Ok(match kind {
        // Preview 1 has no number for a FIFO.
        FileType::Fifo => wire::FT_UNKNOWN,
        kind => kind as i32,
    })
}
#[cold]
#[inline(never)]
fn unknown_type(quiet: Option<Quiet>, handle: HandleId) -> Refusal {
    match quiet.map(|quiet| handle.open_node(quiet)) {
        None => ANOTHER_BY_NOW,
        Some(Node::Stored(inode)) => ground::broken(Place::InodeOfWrongType, inode.number()),
        Some(Node::Computed(_)) => ground::broken(Place::InvalidProcSubject, handle.number()),
    }
}
/// Of a file that has no handle of the store.
#[inline(always)]
fn type_of(kind: FileKind) -> i32 {
    match kind {
        FileKind::Tty | FileKind::Master => wire::FT_CHAR,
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
    }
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
    let behind = Behind::of(Some(file.open_kind(me.quiet())));
    // The computer has to know them first.
    if matches!(behind, Behind::Folder) {
        return Err(Refusal::Outside);
    }
    // The store looks there when it writes.
    if matches!(behind, Behind::Store) {
        let handle = file.open_handle(me.quiet()).row();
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
