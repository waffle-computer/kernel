//! Opening both sides of a terminal, and what is left of it when they close.
use super::names::{TerminalName, console, has_master, usual_mode};
use super::notes::{serve_all, show_page};
use super::sessions::{NOBODY, control, leads, own};
use crate::calls::{Caller, begin};
use crate::files::{bind, free_file};
use crate::held::{Step, opened};
use crate::pipes::{allocate, free_block};
use crate::waits::wake_waiters;
use abi::layout::{Errno, FileKind, Master, access, fd_flag, kept_rows, pty_flag};
use abi::{Answer, Refusal};
use ground::free::Fresh;
use ground::ids::{Fd, FileId, Owner, TerminalId};
use ground::lock::{self, Locked};
use ground::packed::Packed;
use ground::tables::files::{File, FileFlags};
use ground::tables::global;
use ground::tables::processes::Uid;
use ground::tables::terminals::{Settings, Terminal};

/// How a side is opened.
#[derive(Clone, Copy)]
pub struct How {
    flags: FileFlags,
    closes_with_exec: bool,
    /// It may become the terminal of a session that has none, if it can also be read.
    takes: bool,
    /// The number of the device by whose name somebody opens it, or 0 when that is its own name, or none.
    by: i32,
}
impl How {
    /// As `posix_openpt` and `TIOCGPTPEER` say it, in the bits of `layout::pty_flag`.
    #[inline(always)]
    pub fn from_number(flags: i32) -> Result<How, Errno> {
        const ONE_WAY: i32 = pty_flag::RDONLY | pty_flag::WRONLY;
        const OTHERS: i32 = pty_flag::CLOEXEC | pty_flag::NONBLOCK | pty_flag::NOCTTY;
        if flags & !(ONE_WAY | OTHERS) != 0 {
            return Err(Errno::EINVAL);
        }
        let access = match flags & ONE_WAY {
            0 => access::READ | access::WRITE,
            pty_flag::RDONLY => access::READ,
            pty_flag::WRONLY => access::WRITE,
            _ => return Err(Errno::EINVAL),
        };
        let nonblock = if flags & pty_flag::NONBLOCK != 0 {
            fd_flag::NONBLOCK
        } else {
            0
        };
        Ok(How {
            flags: FileFlags::new(nonblock, access, false),
            closes_with_exec: flags & pty_flag::CLOEXEC != 0,
            takes: flags & pty_flag::NOCTTY == 0,
            by: ITS_OWN,
        })
    }
}

/// In the place of the number of a device, for a side that was opened by its own name or without one.
const ITS_OWN: i32 = 0;
/// `open` for a name that leads to a terminal. Not inlined, because every other `open` does without it.
#[inline(never)]
pub fn open_named(
    locked: Locked,
    caller: u32,
    name: TerminalName,
    flags: FileFlags,
    closes_with_exec: bool,
    takes: bool,
) -> Packed<Result<Fd, Errno>> {
    let how = How {
        flags,
        closes_with_exec,
        takes,
        by: ITS_OWN,
    };
    Packed::new(open_as(locked, Caller::of(caller), name, how))
}
#[inline(always)]
fn open_as(locked: Locked, me: Caller, name: TerminalName, how: How) -> Result<Fd, Errno> {
    let terminal = match name {
        TerminalName::New => return make(locked, me, how),
        TerminalName::Other(terminal) => return open_slave(locked, me, terminal, how),
        TerminalName::Own => own(me.process),
        TerminalName::Console => console(),
    };
    // As on Linux, neither of these becomes the terminal of a session that way.
    let how = How {
        takes: false,
        by: name.device(),
        ..how
    };
    open_slave(locked, me, terminal.ok_or(Errno::ENXIO)?, how)
}
/// `posix_openpt`: a new terminal, and its master.
#[unsafe(no_mangle)]
pub extern "C" fn open_master(caller: u32, flags: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        Ok::<Fd, Refusal>(make(locked, me, How::from_number(flags)?)?)
    })
    .into()
}
/// What Linux says to whoever wants the other side of a terminal that is no master.
pub const NO_MASTER: Errno = Errno::EIO;
/// The other side of a master, without a name.
#[unsafe(no_mangle)]
pub extern "C" fn open_peer(caller: u32, fd: i32, flags: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        if me.descriptor(fd).is_none() {
            return Err(Errno::EBADF.into());
        }
        let file = opened(me, fd, Step(0))?;
        match file.row().kind().get() {
            Some(FileKind::Master) => Ok(open_other_side(locked, me, file, flags)?),
            Some(FileKind::Tty) => Err(NO_MASTER.into()),
            _ => Err(Refusal::from(Errno::ENOTTY)),
        }
    })
    .into()
}
#[inline(always)]
pub fn open_other_side(
    locked: Locked,
    me: Caller,
    master: FileId,
    flags: i32,
) -> Result<Fd, Errno> {
    let terminal = master.row().terminal().get();
    open_slave(locked, me, terminal, How::from_number(flags)?)
}

#[inline(always)]
pub fn open_slave(locked: Locked, me: Caller, terminal: TerminalId, how: How) -> Result<Fd, Errno> {
    let row = terminal.row();
    if !has_master(row) {
        return Err(Errno::ENOENT);
    }
    if row.is_locked().get() {
        return Err(Errno::EIO);
    }
    let fd = new_file(locked, me, FileKind::Tty, terminal, how)?;
    locked.add(row.slaves(), 1);
    if !row.had_slave().get() {
        locked.set(row.had_slave(), true);
    }
    // The page's process leads a session too, but nobody sits there. What the page opens stays free for a program.
    let takes = how.takes && how.flags.may_read() && me.worker != Owner::PAGE;
    let is_wanted = takes && leads(me.process) && own(me.process).is_none();
    if is_wanted && row.session().is(NOBODY) {
        control(locked, me.process, terminal);
    }
    Ok(fd)
}
#[inline(always)]
fn make(locked: Locked, me: Caller, how: How) -> Result<Fd, Errno> {
    let terminal =
        new_terminal(locked, LOWEST, Master::Program, me.process.uid().get()).unpack()?;
    // `unlockpt` opens it.
    locked.set(terminal.row().is_locked(), true);
    new_file(locked, me, FileKind::Master, terminal, how)
}
/// The lowest number of a terminal.
pub const LOWEST: u32 = 0;
/// The free one with the lowest number, but none below `from`. It has the settings that every terminal begins with. The last ones are
/// for the page.
#[inline(never)]
pub fn new_terminal(
    locked: Locked,
    from: u32,
    master: Master,
    owner: Uid,
) -> Packed<Result<TerminalId, Errno>> {
    Packed::new(take_terminal(locked, from, master, owner))
}
#[inline(always)]
fn take_terminal(
    locked: Locked,
    from: u32,
    master: Master,
    owner: Uid,
) -> Result<TerminalId, Errno> {
    let is_for_page = master == Master::Page;
    let kept = if is_for_page {
        0
    } else {
        kept_rows::TERMINALS as u32
    };
    let count = TerminalId::MOST - kept;
    let free = || {
        TerminalId::first(count)
            .filter(|terminal| terminal.index() >= from)
            .find_map(|terminal| Fresh::of(locked.quiet(), terminal))
    };
    let new = match free() {
        Some(new) => new,
        None => {
            // We may have taken the lock before its last holder could carry out a close.
            serve_all(locked);
            // A failed open must not undo the close or restore a row we are about to clear.
            locked.savepoint();
            free().ok_or(Errno::ENOSPC)?
        }
    };
    let terminal = new.id();
    let block = allocate(locked, terminal.into(), 1, is_for_page).ok_or(Errno::ENOSPC)?;
    new.clear(locked.quiet());
    for (index, word) in terminal.row().settings().words().iter().enumerate() {
        locked.set(word, Settings::at_first(index as u32));
    }
    locked.fill(new.field(Terminal::block), block);
    locked.fill(new.field(Terminal::master), master);
    locked.fill(new.field(Terminal::owner), owner);
    locked.fill(new.field(Terminal::mode), usual_mode());
    locked.set(terminal.row().is_used(), true);
    Ok(terminal)
}
/// The descriptor of a new open file.
#[inline(always)]
fn new_file(
    locked: Locked,
    me: Caller,
    side: FileKind,
    terminal: TerminalId,
    how: How,
) -> Result<Fd, Errno> {
    let new = free_file(locked.quiet(), me).ok_or(Errno::EMFILE)?;
    let file = new.id();
    locked.fill(new.field(File::refs), 0);
    locked.fill(new.field(File::flags), how.flags);
    locked.fill(new.field(File::terminal), terminal);
    locked.fill(new.field(File::aux), how.by);
    locked.fill(new.field(File::mark), 0);
    locked.set(file.row().kind(), side);
    locked.fill(global::file_hint(), file.next());
    bind(locked, me, file, how.closes_with_exec)
}

// Closing. The open file has gone already.

/// Whoever looks finds out that nobody prints any more.
pub fn close_slave(locked: Locked, terminal: TerminalId) {
    let row = terminal.row();
    locked.add(row.slaves(), -1);
    if !row.slaves().is(0) {
        return;
    }
    wake_waiters(locked, row.master_wait());
    show_page(locked, terminal);
    free_if_unused(locked, terminal);
}
/// When nobody types any more, and nobody has it open.
#[inline(always)]
pub fn free_if_unused(locked: Locked, terminal: TerminalId) {
    let row = terminal.row();
    if !row.master().is(Master::Nobody) || !row.slaves().is(0) {
        return;
    }
    free_block(locked, row.block().get());
    locked.set(row.is_used(), false);
}
