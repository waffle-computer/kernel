//! Opening both sides of a terminal, and what is left of it when they close.
use super::notes::show_page;
use super::sessions::{NOBODY, control, leads, own};
use crate::calls::{Caller, begin};
use crate::files::{bind, free_file};
use crate::held::{Step, opened};
use crate::pipes::{allocate, free_block};
use crate::waits::wake_waiters;
use abi::layout::{Device, Errno, FileKind, Master, access, fd_flag, kept_rows, pty, pty_flag};
use abi::{Answer, Numbered, Refusal};
use ground::free::Fresh;
use ground::ids::{Fd, FileId, TerminalId};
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
        })
    }
}

/// What the name of a terminal leads to.
#[derive(Clone, Copy)]
pub enum TerminalName {
    /// `/dev/tty`: the terminal of the caller's session.
    Own,
    /// `/dev/ptmx`: a new one, and its master.
    New,
    Other(TerminalId),
}
impl TerminalName {
    /// None for a device that is no terminal.
    #[inline(always)]
    pub fn of(device: i32) -> Option<TerminalName> {
        if device == Device::Tty.number() {
            return Some(TerminalName::Own);
        }
        if device == pty::PTMX {
            return Some(TerminalName::New);
        }
        TerminalId::from_number(device.wrapping_sub(pty::PTY_MAJOR)).map(TerminalName::Other)
    }
}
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
        takes: takes && !matches!(name, TerminalName::Own),
    };
    Packed::new(open_as(locked, Caller::of(caller), name, how))
}
#[inline(always)]
fn open_as(locked: Locked, me: Caller, name: TerminalName, how: How) -> Result<Fd, Errno> {
    let terminal = match name {
        TerminalName::New => return make(locked, me, how),
        TerminalName::Own => own(me.process).ok_or(Errno::ENXIO)?,
        TerminalName::Other(terminal) => terminal,
    };
    open_slave(locked, me, terminal, how)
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
/// The other side of a master, without a name.
#[unsafe(no_mangle)]
pub extern "C" fn open_peer(caller: u32, fd: i32, flags: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        if me.descriptor(fd).is_none() {
            return Err(Errno::EBADF.into());
        }
        let file = opened(me, fd, Step(0))?;
        if !file.row().kind().is(FileKind::Master) {
            return Err(Errno::ENOTTY.into());
        }
        Ok::<Fd, Refusal>(open_other_side(locked, me, file, flags)?)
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
    // Its name goes with the master, also when somebody still has this side open.
    if !row.is_used().get() || row.master().is(Master::Nobody) {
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
    let takes = how.takes && how.flags.may_read();
    let is_wanted = takes && leads(me.process) && own(me.process).is_none();
    if is_wanted && row.session().is(NOBODY) {
        control(locked, me.process, terminal);
    }
    Ok(fd)
}
#[inline(always)]
fn make(locked: Locked, me: Caller, how: How) -> Result<Fd, Errno> {
    let terminal = new_terminal(locked, LOWEST, Master::Program, me.process.uid().get())?;
    // `unlockpt` opens it.
    locked.set(terminal.row().is_locked(), true);
    new_file(locked, me, FileKind::Master, terminal, how)
}
/// The lowest number of a terminal.
pub const LOWEST: u32 = 0;
/// The free one with the lowest number, but none below `from`. It has the settings that every terminal begins with. The last ones are
/// for the page.
#[inline(always)]
pub fn new_terminal(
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
    let new = TerminalId::first(count)
        .filter(|terminal| terminal.index() >= from)
        .find_map(|terminal| Fresh::of(locked.quiet(), terminal))
        .ok_or(Errno::ENOSPC)?;
    let terminal = new.id();
    let block = allocate(locked, terminal.into(), 1, is_for_page).ok_or(Errno::ENOSPC)?;
    new.clear(locked.quiet());
    for (index, word) in terminal.row().settings().words().iter().enumerate() {
        locked.set(word, Settings::at_first(index as u32));
    }
    locked.fill(new.field(Terminal::block), block);
    locked.fill(new.field(Terminal::master), master);
    locked.fill(new.field(Terminal::owner), owner);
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
    locked.fill(new.field(File::aux), 0);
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
