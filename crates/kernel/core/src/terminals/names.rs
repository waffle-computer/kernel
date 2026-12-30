//! What the names of terminals lead to, those in `/dev/pts` and the others in `/dev`. Every number has its node there from the
//! start. As on Linux it is a name only while somebody has the master, and who may use it is said by the terminal, not by the node.
//!
//! A program knows by the number of a file that a name and a descriptor are the same: `ttyname` compares them. A side of a terminal
//! can be open without any name, so what `stat` tells as that number comes from what the name leads to, and not from the node.
use crate::path::{Rights, Who};
use abi::layout::{
    Device, Errno, FileKind, FileType, Master, file_system, kernel, pty, terminal_device,
    terminal_number,
};
use abi::{Numbered, Refusal};
use ground::ids::TerminalId;
use ground::lock::Locked;
use ground::packed::Packed;
use ground::say;
use ground::tables::area::Found;
use ground::tables::files::File;
use ground::tables::global;
use ground::tables::processes::{Gid, Uid};
use ground::tables::store::{Inode, Mode};
use ground::tables::terminals::Terminal;
use ground::text::Text;

/// What the name of a terminal leads to.
#[derive(Clone, Copy)]
pub enum TerminalName {
    /// `/dev/tty`: the terminal of the caller's session.
    Own,
    /// `/dev/ptmx`: a new one, and its master.
    New,
    /// `/dev/console`: the terminal that a booted system begins with.
    Console,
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
        if device == terminal_device::CONSOLE {
            return Some(TerminalName::Console);
        }
        TerminalId::from_number(device.wrapping_sub(pty::PTY_MAJOR)).map(TerminalName::Other)
    }
    /// The name that has this node. None for everything that isn't a terminal.
    #[inline(always)]
    pub fn at(node: &Inode) -> Option<TerminalName> {
        if !node.mode().get().is(FileType::Char) {
            return None;
        }
        TerminalName::of(node.aux().get())
    }
    /// By which name a program has opened this side of a terminal. What it opened without one has the usual name.
    #[inline(always)]
    pub fn of_open(file: &File) -> TerminalName {
        if file.kind().is(FileKind::Master) {
            return TerminalName::New;
        }
        let own = TerminalName::Other(file.terminal().get());
        TerminalName::of(file.aux().get()).unwrap_or(own)
    }
    /// The number of the device that `stat` tells.
    #[inline(always)]
    pub fn device(self) -> i32 {
        match self {
            TerminalName::Own => Device::Tty.number(),
            TerminalName::New => pty::PTMX,
            TerminalName::Console => terminal_device::CONSOLE,
            TerminalName::Other(terminal) => pty::PTY_MAJOR + terminal.index() as i32,
        }
    }
    /// The number of the file. In the same file system are the open files of another kind of terminal, which come first.
    #[inline(always)]
    pub fn file(self) -> i32 {
        const FIRST: i32 = kernel::MAX_FILES + 1;
        const PAIRS: i32 = FIRST + 3;
        match self {
            TerminalName::Own => FIRST,
            TerminalName::New => FIRST + 1,
            TerminalName::Console => FIRST + 2,
            TerminalName::Other(terminal) => PAIRS + terminal.index() as i32,
        }
    }
    /// Whether anybody can find it. The name of a side goes with the master, also when somebody still has the side open.
    #[inline(always)]
    pub fn is_there(self) -> bool {
        match self {
            TerminalName::Own | TerminalName::New | TerminalName::Console => true,
            TerminalName::Other(terminal) => has_master(terminal.row()),
        }
    }
    /// The terminal that says who may use it. None where the node says that.
    #[inline(always)]
    fn terminal(self) -> Option<TerminalId> {
        match self {
            TerminalName::Own | TerminalName::New => None,
            TerminalName::Console => console(),
            TerminalName::Other(terminal) => Some(terminal),
        }
    }
    #[inline(always)]
    fn rights(self) -> Option<Rights> {
        self.terminal().map(|terminal| rights_of(terminal.row()))
    }
}
#[inline(always)]
pub fn has_master(terminal: &Terminal) -> bool {
    terminal.is_used().get() && !terminal.master().is(Master::Nobody)
}
/// The console, while the page has it. After it was closed a program may have a terminal with this number, which is another one.
#[inline(always)]
pub fn console() -> Option<TerminalId> {
    let terminal = TerminalId::at(terminal_number::CONSOLE);
    let row = terminal.row();
    let is_it = !global::first().is(None) && row.is_used().get() && row.master().is(Master::Page);
    is_it.then_some(terminal)
}

// Whom they belong to

/// The group of all terminals.
const GROUP: Gid = Gid(5);
/// Of a new terminal. Others of its group may write to its user, and read nothing.
#[inline(always)]
pub fn usual_mode() -> Mode {
    const OWN: u32 = 0o620;
    Mode::new(FileType::Char, OWN)
}
/// A side belongs to whoever has opened the master.
#[inline(always)]
fn rights_of(terminal: &Terminal) -> Rights {
    let mode = terminal.mode().get();
    Rights {
        uid: terminal.owner().get(),
        gid: GROUP,
        // One without any permissions still says that it is a device.
        mode: if mode == Mode::FREE {
            usual_mode()
        } else {
            mode
        },
    }
}
/// Everybody may open these, and what they get is their own.
const FOR_ALL: u32 = 0o666;

/// Who may use what this node leads to, whatever it is.
#[inline(never)]
pub fn may_use(who: Who, node: &Inode, wanted: i32) -> Packed<Result<(), Refusal>> {
    Packed::new(look_at(node).and_then(|rights| rights.let_use(who, wanted)))
}
#[inline(always)]
fn look_at(node: &Inode) -> Result<Rights, Refusal> {
    let Some(name) = TerminalName::at(node) else {
        return Ok(Rights::of(node));
    };
    if !name.is_there() {
        return Err(Errno::ENOENT.into());
    }
    Ok(name.rights().unwrap_or(Rights::of(node)))
}

// Changing that

/// The terminal whose mode `chmod` changes for this node. None when the node has its own, as every file that is no terminal.
#[inline(always)]
pub fn behind(node: &Inode) -> Result<Option<TerminalId>, Refusal> {
    let Some(name) = TerminalName::at(node) else {
        return Ok(None);
    };
    if !name.is_there() {
        return Err(Errno::ENOENT.into());
    }
    Ok(name.terminal())
}
/// It decides who can open the terminal from now on, and nothing for those who have it open.
#[inline(always)]
pub fn set_mode(
    locked: Locked,
    who: Who,
    terminal: TerminalId,
    permissions: u32,
) -> Result<(), Refusal> {
    let row = terminal.row();
    locked.set(row.mode(), rights_of(row).permitting(who, permissions)?);
    Ok(())
}
/// `fchmod`, for a side of a terminal.
#[inline(never)]
pub fn set_open_mode(
    locked: Locked,
    who: Who,
    file: &File,
    permissions: u32,
) -> Packed<Result<(), Refusal>> {
    let changed = match TerminalName::of_open(file) {
        TerminalName::Console | TerminalName::Other(_) => {
            set_mode(locked, who, file.terminal().get(), permissions)
        }
        // Nothing here leads to the node of the name. On Linux root changes that.
        TerminalName::Own | TerminalName::New if who.uid == Uid::ROOT => Err(Errno::EROFS.into()),
        TerminalName::Own | TerminalName::New => Err(Errno::EPERM.into()),
    };
    Packed::new(changed)
}

// What they say of themselves

/// What `stat` tells about a name of a terminal, where `out` has what its node says.
#[inline(never)]
pub fn tell_named(out: &Found, name: TerminalName) {
    tell_rights(out, name);
    put_number(out, name);
}
/// Only who may use it, where the terminal says that and not the node.
#[inline(always)]
pub fn tell_rights(out: &Found, name: TerminalName) {
    if let Some(rights) = name.rights() {
        put_rights(out, rights);
    }
}
/// What `fstat` tells about a side that is open. Of all that it doesn't say here `out` has the usual.
#[inline(never)]
pub fn tell_open(out: &Found, file: &File) {
    let name = TerminalName::of_open(file);
    let rights = match name {
        TerminalName::Own | TerminalName::New => Rights {
            uid: Uid::ROOT,
            gid: GROUP,
            mode: Mode::new(FileType::Char, FOR_ALL),
        },
        TerminalName::Console | TerminalName::Other(_) => rights_of(file.terminal().get().row()),
    };
    put_rights(out, rights);
    put_number(out, name);
    out.device_or_pages().put(name.device() as u32);
}
const FILE_SYSTEM: u32 = 24;
const KIND_AND_PERMISSIONS: u32 = (1 << FILE_SYSTEM) - 1;
#[inline(always)]
fn put_rights(out: &Found, rights: Rights) {
    out.uid().put(rights.uid);
    out.gid().put(rights.gid);
    out.mode().put(rights.mode.bits());
}
#[inline(always)]
fn put_number(out: &Found, name: TerminalName) {
    let mode = out.mode().get() & KIND_AND_PERMISSIONS;
    out.mode()
        .put(mode | (file_system::TERMINALS as u32) << FILE_SYSTEM);
    out.file().put(name.file());
}
/// The name by which it was opened, as the links of open files in `/proc` say it.
#[inline(always)]
pub fn say_name(text: Text, file: &File) {
    match TerminalName::of_open(file) {
        TerminalName::Own => say!(text, "/dev/tty"),
        TerminalName::New => say!(text, "/dev/ptmx"),
        TerminalName::Console => say!(text, "/dev/console"),
        TerminalName::Other(terminal) => {
            say!(text, "/dev/pts/");
            text.number(terminal.index() as u64);
        }
    }
}
