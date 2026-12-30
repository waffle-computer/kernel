//! What an open file is, and what a program changes of a file besides its names and bytes: the mode and the times.
use crate::calls::{
    ANOTHER_BY_NOW, Behind, Caller, Given, begin, handle_of, inode_at, node_at, with_paths,
};
use crate::files::find_goal;
use crate::filled::counted;
use crate::inodes::{Times, dirty_inode};
use crate::notices::{tell_found, tell_open};
use crate::path::{Ending, Goal, Nameless, Rights, Who};
use crate::pipes::{held, pipe_time};
use crate::proc;
use crate::stat::{Head64, read_row};
use crate::terminals::{self, TerminalName};
use abi::layout::{Errno, FileType, file_system, may, set_time, store, terminal_device, told};
use abi::{Answer, Refusal, follow};
use core::arch::wasm32::v128;
use ground::Place;
use ground::edit::{Edit, Names, edit};
use ground::host;
use ground::ids::{FileId, HandleId, InodeId, Node};
use ground::lock::{self, Locked, Outside, Quiet};
use ground::packed::Packed;
use ground::tables::area::{Found, Loaded};
use ground::tables::files::{Descriptor, File};
use ground::tables::processes::{Gid, Uid};
use ground::tables::store::{Inode, Mode};
use ground::word::Word;

/// As `stat_into`, for an open file.
#[unsafe(no_mangle)]
pub extern "C" fn fstat_into(caller: u32, fd: i32) -> Loaded {
    let (me, mut outside) = begin(caller);
    fstat(&mut outside, me, fd).into()
}
#[inline(always)]
fn fstat(outside: &mut Outside, me: Caller, fd: i32) -> Result<&'static Found, Refusal> {
    let open = || me.descriptor(fd).map(Descriptor::file).ok_or(Errno::EBADF);
    // Nobody else can close it then. Only its inode may be changing.
    if me.is_alone() {
        match tell(None, me, open()?) {
            Err(ANOTHER_BY_NOW) => {}
            told => return told.map(|told| counted(me.area(), told)),
        }
    }
    let told = lock::with_hot(outside, me.worker, |locked| {
        tell(Some(locked.quiet()), me, open()?)
    });
    told.map(|told| counted(me.area(), told))
}
/// The same for what a path has led to and what has no name.
#[inline(never)]
pub fn tell_nameless(quiet: Quiet, caller: u32, file: FileId) -> Packed<Result<(), Refusal>> {
    let behind = Behind::of(file.row().kind().get());
    Packed::new(tell_by_row(
        Some(quiet),
        Caller::of(caller).area().out(),
        file,
        behind,
    ))
}
/// Without the lock this can say [`ANOTHER_BY_NOW`] if the file changed. Files in `/proc`, pipes and sockets always
/// need the lock.
#[inline(always)]
fn tell(quiet: Option<Quiet>, me: Caller, file: FileId) -> Result<&'static Found, Refusal> {
    let row = file.row();
    let out = me.area().out();
    let behind = Behind::of(row.kind().get());
    match behind {
        Behind::Store => match (node_at(quiet, handle_of(quiet, row)?)?, quiet) {
            (Node::Stored(inode), _) => {
                tell_stored(quiet, me, inode)?;
                // `O_PATH` opens the name itself.
                if let Some(name) = TerminalName::at(inode.row()) {
                    terminals::tell_named(out, name);
                }
            }
            (Node::Computed(file), Some(quiet)) => {
                proc::stat(quiet, file, me.thread.home().get(), out)?;
            }
            (Node::Computed(_), None) => return Err(ANOTHER_BY_NOW),
        },
        Behind::Fifo => {
            let name = match quiet {
                Some(quiet) => row.fifo_name(quiet),
                None => row.name().get().ok_or(ANOTHER_BY_NOW)?,
            };
            tell_stored(quiet, me, inode_at(quiet, name)?)?;
        }
        // An inherited file can change even when this process has only one thread.
        Behind::Pipe(_) | Behind::Socket if quiet.is_none() => return Err(ANOTHER_BY_NOW),
        Behind::Pipe(_)
        | Behind::Terminal
        | Behind::Tty
        | Behind::Master
        | Behind::Event
        | Behind::Timer
        | Behind::Signals
        | Behind::Epoll
        | Behind::Socket
        | Behind::Watching
        | Behind::Process
        | Behind::Folder
        | Behind::Elsewhere => tell_by_row(quiet, out, file, behind)?,
    }
    Ok(out)
}
#[inline(always)]
fn tell_stored(quiet: Option<Quiet>, me: Caller, inode: InodeId) -> Result<(), Refusal> {
    let before = inode.row().seq().load();
    if read_row(me.area(), me.area().out(), inode, before) {
        return Ok(());
    }
    match quiet {
        None => Err(ANOTHER_BY_NOW),
        Some(_) => ground::broken(Place::UnreadableInode, inode.number()),
    }
}
/// What has no file says all in its own rows.
#[inline(always)]
fn tell_by_row(
    quiet: Option<Quiet>,
    out: &Found,
    file: FileId,
    behind: Behind,
) -> Result<(), Refusal> {
    let row = file.row();
    match behind {
        Behind::Pipe(_) => {
            let pipe = row.pipe().get();
            let shared = pipe.row();
            tell_mode(out, pipe.index(), file_system::PIPES, shared.mode().get());
            out.uid().put(row.uid().get());
            out.gid().put(row.gid().get());
            out.size().put(held(shared) as i64);
            out.accessed().put(shared.accessed().get());
            out.modified().put(shared.modified().get());
            out.changed().put(shared.changed().get());
        }
        Behind::Terminal => {
            tell_row(out, file.index(), file_system::TERMINALS, FileType::Char);
            let device = terminal_device::PTY_MAJOR + row.terminal().get().index() as i32;
            out.device_or_pages().put(device as u32);
        }
        Behind::Event
        | Behind::Timer
        | Behind::Signals
        | Behind::Epoll
        | Behind::Watching
        | Behind::Process => {
            tell_row(out, file.index(), file_system::OTHERS, FileType::Unknown);
        }
        Behind::Socket => {
            let socket = row.socket().get().row();
            tell_mode(out, file.index(), file_system::OTHERS, socket.mode().get());
            out.accessed().put(socket.accessed().get());
            out.modified().put(socket.modified().get());
            out.changed().put(socket.changed().get());
            out.uid().put(row.uid().get());
            out.gid().put(row.gid().get());
        }
        Behind::Tty | Behind::Master => {
            tell_row(out, 0, file_system::TERMINALS, FileType::Char);
            terminals::tell_open(out, row);
        }
        Behind::Folder => return Err(Refusal::Outside),
        Behind::Store | Behind::Fifo | Behind::Elsewhere if quiet.is_none() => {
            return Err(ANOTHER_BY_NOW);
        }
        Behind::Store | Behind::Fifo | Behind::Elsewhere => row.broken(Place::InvalidOpenFileKind),
    }
    Ok(())
}
/// What all of these have in common. The number is that of the row at `index`, there are no times, and root is the owner.
#[inline(always)]
fn tell_row(out: &Found, index: u32, system: i32, kind: FileType) {
    const PRIVATE: u32 = 0o600;
    tell_mode(out, index, system, Mode::new(kind, PRIVATE));
}
#[inline(always)]
fn tell_mode(out: &Found, index: u32, system: i32, mode: Mode) {
    const SYSTEM: u32 = 24;
    out.file().put(1 + index as i32);
    out.mode().put((system as u32) << SYSTEM | mode.bits());
    out.uid().put(Uid::ROOT);
    out.gid().put(Gid::ROOT);
    out.links().put(1);
    out.device_or_pages().put(0);
    out.size().put(0);
    out.accessed().put(0);
    out.modified().put(0);
    out.changed().put(0);
}
/// For whoever changes more than its bytes, with the handle, which knows by which name the file was found.
#[inline(always)]
fn opened_inode(
    quiet: Quiet,
    file: &File,
    behind: Behind,
    otherwise: Errno,
) -> Result<(HandleId, InodeId), Refusal> {
    let handle = if let Behind::Fifo = behind {
        file.fifo_name(quiet)
    } else {
        behind.stored_or(Some(quiet), file, otherwise)?;
        file.open_handle(quiet)
    };
    Ok((handle, changeable(handle.open_node(quiet))?))
}
#[inline(always)]
pub fn is_link(node: Node) -> bool {
    match node {
        Node::Stored(inode) => inode.row().mode().get().is(FileType::Link),
        Node::Computed(file) => proc::is_link(file),
    }
}
/// The inode, for whoever changes more than its bytes. Of `/proc` nobody can.
#[inline(always)]
fn changeable(node: Node) -> Result<InodeId, Errno> {
    match node {
        Node::Stored(inode) => Ok(inode),
        Node::Computed(_) => Err(Errno::EPERM),
    }
}

// Modes

/// `chmod`. `mode` has the permissions, and above them whether to follow a link at the end of the path. A link itself has none that
/// somebody could change.
#[unsafe(no_mangle)]
pub extern "C" fn chmod(
    caller: u32,
    directory: i32,
    mode: u32,
    bytes: u32,
    a: v128,
    b: v128,
    c: v128,
    d: v128,
) -> Answer {
    let follows = mode & follow::WITH_MODE as u32 != 0;
    let given = Given::new(directory, follows, bytes, Head64(a, b, c, d));
    with_paths(caller, |outside, me| {
        let ms = host::now(outside);
        edit(outside, me.worker, |edit| {
            let question = given.by(edit.quiet(), me)?;
            let node = match find_goal(edit.quiet(), question)?.ending() {
                Ending::File(node) => node,
                Ending::Nameless(Nameless { file, .. }) => {
                    return set_nameless_mode(*edit, question.who, file.row(), mode, ms);
                }
            };
            if is_link(node) {
                return Err(Errno::ENOTSUP.into());
            }
            let inode = changeable(node)?;
            if let Some(terminal) = terminals::behind(inode.row())? {
                terminals::set_mode(*edit, question.who, terminal, mode)?;
            } else {
                set_mode(edit, question.who, inode, mode, ms)?;
            }
            tell_found(*edit, told::ATTRIBUTES, inode, question);
            Ok(())
        })
    })
}
/// Ownership travels with the open file. Pipes and sockets keep their own mode and times outside the store.
struct Attributes {
    mode: &'static Word<Mode>,
    accessed: &'static Word<i64>,
    modified: &'static Word<i64>,
    changed: &'static Word<i64>,
}
impl Attributes {
    #[inline(always)]
    fn of(file: &File) -> Result<Attributes, Refusal> {
        match Behind::of(file.kind().get()) {
            Behind::Pipe(_) => {
                let row = file.pipe().get().row();
                Ok(Attributes {
                    mode: row.mode(),
                    accessed: row.accessed(),
                    modified: row.modified(),
                    changed: row.changed(),
                })
            }
            Behind::Socket => {
                let row = file.socket().get().row();
                Ok(Attributes {
                    mode: row.mode(),
                    accessed: row.accessed(),
                    modified: row.modified(),
                    changed: row.changed(),
                })
            }
            _ => Err(Errno::EPERM.into()),
        }
    }
    #[inline(always)]
    fn rights(&self, file: &File) -> Rights {
        Rights {
            uid: file.uid().get(),
            gid: file.gid().get(),
            mode: self.mode.get(),
        }
    }
    /// Preserve the order of changes within a millisecond.
    #[inline(always)]
    fn touch(&self, locked: Locked, ms: f64) {
        let latest = pipe_time(ms).max(self.changed.get() + 1);
        locked.set(self.changed, latest);
    }
}
#[inline(always)]
fn set_nameless_mode(
    locked: Locked,
    who: Who,
    file: &File,
    mode: u32,
    ms: f64,
) -> Result<(), Refusal> {
    let behind = Behind::of(file.kind().get());
    if let Behind::Tty | Behind::Master = behind {
        return terminals::set_open_mode(locked, who, file, mode).unpack();
    }
    let attributes = Attributes::of(file)?;
    locked.set(
        attributes.mode,
        attributes.rights(file).permitting(who, mode)?,
    );
    attributes.touch(locked, ms);
    Ok(())
}
/// `fchmod`
#[unsafe(no_mangle)]
pub extern "C" fn chmod_open(caller: u32, fd: i32, mode: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let ms = host::now(&outside);
    edit(&mut outside, me.worker, |edit| {
        let file = me.file(fd)?;
        let who = Who::of(me.process);
        let behind = Behind::of(file.kind().get());
        if let Behind::Pipe(_) | Behind::Socket | Behind::Tty | Behind::Master = behind {
            return set_nameless_mode(*edit, who, file, mode, ms);
        }
        let (handle, inode) = opened_inode(edit.quiet(), file, behind, Errno::ESPIPE)?;
        set_mode(edit, who, inode, mode, ms)?;
        tell_open(*edit, told::ATTRIBUTES, inode, handle);
        Ok(())
    })
    .into()
}
#[inline(always)]
fn set_mode(
    edit: Edit,
    who: Who,
    inode: InodeId,
    permissions: u32,
    ms: f64,
) -> Result<(), Refusal> {
    const SEARCH: u32 = 0o111;
    let row = inode.row();
    let old = row.mode().get();
    let new = Rights::of(row).permitting(who, permissions)?;
    crate::memory_files::seals::allow_mode(edit.quiet(), inode, new)?;
    if old.is(FileType::Dir) && (old.bits() ^ new.bits()) & SEARCH != 0 {
        edit.open_names(Names::Stay, inode, inode);
    } else {
        edit.open(inode);
    }
    edit.set(row.mode(), new);
    edit.set(row.changed(), Times::take(edit.quiet(), ms).latest);
    dirty_inode(edit, inode);
    Ok(())
}
#[inline(always)]
pub fn owns(who: Who, row: &Inode) -> bool {
    who.uid == Uid::ROOT || row.uid().is(who.uid)
}

// Times

/// What a program wants for the two times of a file that it can set.
#[derive(Clone, Copy)]
struct NewTimes {
    /// Of the bits in `layout::set_time`.
    which: i32,
    accessed: i64,
    modified: i64,
}
impl NewTimes {
    const READ: i32 = set_time::ATIME | set_time::ATIME_NOW;
    const WRITTEN: i32 = set_time::MTIME | set_time::MTIME_NOW;
    /// Or the answer of a call that need not even look at the file: no time can be a given one and the present one at once, and when
    /// both stay as they are, Linux asks nothing else.
    #[inline(always)]
    fn new(which: i32, accessed: i64, modified: i64) -> Result<NewTimes, Answer> {
        let is_clear = which & !(Self::READ | Self::WRITTEN) == 0
            && which & Self::READ != Self::READ
            && which & Self::WRITTEN != Self::WRITTEN;
        if !is_clear {
            return Err(Refusal::from(Errno::EINVAL).into());
        }
        if which == 0 {
            return Err(Answer::DONE);
        }
        Ok(NewTimes {
            which,
            accessed,
            modified,
        })
    }
    #[inline(always)]
    fn has(self, what: i32) -> bool {
        self.which & what != 0
    }
    /// What the time of the last read becomes, if it changes.
    #[inline(always)]
    fn accessed(self, now: i64) -> Option<i64> {
        if self.has(set_time::ATIME_NOW) {
            return Some(now);
        }
        self.has(set_time::ATIME).then_some(self.accessed)
    }
    #[inline(always)]
    fn modified(self, now: i64) -> Option<i64> {
        if self.has(set_time::MTIME_NOW) {
            return Some(now);
        }
        self.has(set_time::MTIME).then_some(self.modified)
    }
    /// What it is called on Linux, one of the bits in `layout::told`.
    #[inline(always)]
    fn change(self) -> i32 {
        match (self.has(Self::READ), self.has(Self::WRITTEN)) {
            (true, true) => told::ATTRIBUTES,
            (true, false) => told::READ,
            (false, _) => told::WRITTEN,
        }
    }
    /// Whoever may write a file may do that, and everything else is for its owner.
    #[inline(always)]
    fn are_both_now(self) -> bool {
        self.has(set_time::ATIME_NOW) && self.has(set_time::MTIME_NOW)
    }
}
/// `futimens`
#[unsafe(no_mangle)]
pub extern "C" fn set_times(
    caller: u32,
    fd: i32,
    which: i32,
    accessed: i64,
    modified: i64,
) -> Answer {
    let new = match NewTimes::new(which, accessed, modified) {
        Ok(new) => new,
        Err(answer) => return answer,
    };
    let (me, mut outside) = begin(caller);
    let ms = host::now(&outside);
    edit(&mut outside, me.worker, |edit| {
        let file = me.file(fd)?;
        let behind = Behind::of(file.kind().get());
        if let Behind::Pipe(_) | Behind::Socket = behind {
            return give_nameless_times(*edit, Who::of(me.process), file, new, ms);
        }
        let (handle, inode) = opened_inode(edit.quiet(), file, behind, Errno::EBADF)?;
        give_times(edit, Who::of(me.process), inode, new, ms)?;
        tell_open(*edit, new.change(), inode, handle);
        Ok(())
    })
    .into()
}
/// `utimensat`
#[unsafe(no_mangle)]
pub extern "C" fn set_times_at(
    caller: u32,
    directory: i32,
    follow: i32,
    bytes: u32,
    a: v128,
    b: v128,
    c: v128,
    d: v128,
    which: i32,
    accessed: i64,
    modified: i64,
) -> Answer {
    let new = match NewTimes::new(which, accessed, modified) {
        Ok(new) => new,
        Err(answer) => return answer,
    };
    let given = Given::new(directory, follow != 0, bytes, Head64(a, b, c, d));
    with_paths(caller, |outside, me| {
        let ms = host::now(outside);
        edit(outside, me.worker, |edit| {
            let question = given.by(edit.quiet(), me)?;
            let inode = match find_goal(edit.quiet(), question)?.ending() {
                Ending::File(Node::Stored(inode)) => inode,
                Ending::File(Node::Computed(file)) => {
                    let (uid, are_now) = (question.who.uid, new.are_both_now());
                    return Ok(proc::may_give_times(edit.quiet(), uid, file, are_now)?);
                }
                Ending::Nameless(Nameless { file, .. }) => {
                    return give_nameless_times(*edit, question.who, file.row(), new, ms);
                }
            };
            give_times(edit, question.who, inode, new, ms)?;
            tell_found(*edit, new.change(), inode, question);
            Ok(())
        })
    })
}
#[inline(always)]
fn give_nameless_times(
    locked: Locked,
    who: Who,
    file: &File,
    new: NewTimes,
    ms: f64,
) -> Result<(), Refusal> {
    let row = Attributes::of(file)?;
    new.check(who, row.rights(file))?;
    row.touch(locked, ms);
    new.apply(locked, pipe_time(ms), row.accessed, row.modified);
    Ok(())
}
#[inline(always)]
fn give_times(edit: Edit, who: Who, inode: InodeId, new: NewTimes, ms: f64) -> Result<(), Refusal> {
    let row = inode.row();
    new.check(who, Rights::of(row))?;
    edit.open(inode);
    let times = Times::take(edit.quiet(), ms);
    edit.set(row.changed(), times.latest);
    new.apply(*edit, times.now, row.accessed(), row.modified());
    dirty_inode(edit, inode);
    Ok(())
}
impl NewTimes {
    #[inline(always)]
    fn check(self, who: Who, rights: Rights) -> Result<(), Refusal> {
        if who.uid == Uid::ROOT || rights.uid == who.uid {
            return Ok(());
        }
        if !self.are_both_now() {
            return Err(Errno::EPERM.into());
        }
        rights.let_use(who, may::WRITE)
    }
    #[inline(always)]
    fn apply(self, locked: Locked, now: i64, accessed: &Word<i64>, modified: &Word<i64>) {
        if let Some(value) = self.accessed(now) {
            locked.set(accessed, value);
        }
        if let Some(value) = self.modified(now) {
            locked.set(modified, value);
        }
    }
}

// Whether somebody may use a file

/// `access`. `wanted` has bits as `layout::may` has them, and above them whether to follow a link at the end of the path.
#[unsafe(no_mangle)]
pub extern "C" fn access(
    caller: u32,
    directory: i32,
    wanted: i32,
    bytes: u32,
    a: v128,
    b: v128,
    c: v128,
    d: v128,
) -> Answer {
    let follows = wanted & follow::WITH_RIGHTS != 0;
    let given = Given::new(directory, follows, bytes, Head64(a, b, c, d));
    with_paths(caller, |outside, me| {
        lock::with(outside, me.worker, |locked| {
            let quiet = locked.quiet();
            let question = given.by(quiet, me)?;
            let goal = find_goal(quiet, question)?;
            may_use(quiet, caller, question.who, goal, wanted).unpack()
        })
    })
}
/// Whether this user may use what a path has led to.
#[inline(never)]
pub fn may_use(
    quiet: Quiet,
    caller: u32,
    who: Who,
    goal: Goal,
    wanted: i32,
) -> Packed<Result<(), Refusal>> {
    let area = Caller::of(caller).area();
    Packed::new(match goal.ending() {
        Ending::File(Node::Stored(inode)) if TerminalName::at(inode.row()).is_some() => {
            terminals::may_use(who, inode.row(), wanted).unpack()
        }
        Ending::File(Node::Stored(inode)) => Rights::of(inode.row()).let_use(who, wanted),
        Ending::File(Node::Computed(file)) => {
            proc::may_use(quiet, who.uid, file, wanted).map_err(Refusal::from)
        }
        Ending::Nameless(Nameless { file, .. }) => tell_nameless(quiet, caller, file)
            .unpack()
            .and_then(|()| told_rights(area.out()).let_use(who, wanted)),
    })
}
/// Of an open file that isn't in the store, which `out` tells about. None of them is a directory.
#[inline(always)]
pub fn told_rights(out: &Found) -> Rights {
    Rights {
        uid: out.uid().get(),
        gid: out.gid().get(),
        mode: Mode::new(
            FileType::Unknown,
            out.mode().get() & store::PERMISSIONS as u32,
        ),
    }
}
