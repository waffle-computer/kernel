//! What an open file is, and what a program changes of a file besides its names and bytes: the mode and the times.
use crate::calls::{Behind, Caller, Given, begin, with_paths};
use crate::files::find_node;
use crate::inodes::{Times, dirty_inode};
use crate::notices::{tell_found, tell_open};
use crate::path::Who;
use crate::pipes::held;
use crate::proc;
use crate::stat::{Head64, is_terminal, read_row};
use abi::layout::{Errno, FileType, file_system, may, mode_bit, set_time, terminal_device, told};
use abi::{Answer, Refusal, follow};
use core::arch::wasm32::v128;
use ground::edit::{Edit, Names, edit};
use ground::host;
use ground::ids::{HandleId, InodeId, Node};
use ground::lock::{self, Outside, Quiet};
use ground::tables::area::{Found, Loaded};
use ground::tables::files::File;
use ground::tables::processes::{Gid, Uid};
use ground::tables::store::Inode;
use ground::word::{OrZero, Word};

/// As `stat_into`, for an open file.
#[unsafe(no_mangle)]
pub extern "C" fn fstat_into(caller: u32, fd: i32) -> Loaded {
    let (me, mut outside) = begin(caller);
    fstat(&mut outside, me, fd).into()
}
#[inline(always)]
fn fstat(outside: &mut Outside, me: Caller, fd: i32) -> Result<&'static Found, Refusal> {
    // Nobody else can close it then. Only its inode may be changing.
    if me.is_alone()
        && let Some(told) = tell(None, me, fd)?
    {
        return Ok(told);
    }
    lock::with_hot(outside, me.worker, |locked| {
        tell(Some(locked.quiet()), me, fd)?.ok_or(Refusal::NotHere)
    })
}
/// Nothing when somebody was changing the file, or when it is one of `/proc`, which is looked at with the lock.
#[inline(always)]
fn tell(quiet: Option<Quiet>, me: Caller, fd: i32) -> Result<Option<&'static Found>, Refusal> {
    let file = me.descriptor(fd).ok_or(Errno::EBADF)?.file();
    let row = file.row();
    let out = me.area().out();
    match Behind::of(row.kind().get()) {
        Behind::Store => match (node_on(row.handle())?, quiet) {
            (Node::Stored(inode), _) => {
                if is_terminal(inode.row()) {
                    return Err(Refusal::NotHere);
                }
                let before = inode.row().seq().load();
                if !read_row(me.area(), out, inode, before) {
                    return Ok(None);
                }
            }
            (Node::Computed(file), Some(quiet)) => {
                proc::stat(quiet, file, me.thread.home().get(), out)?;
            }
            (Node::Computed(_), None) => return Ok(None),
        },
        Behind::Fifo => {
            let Node::Stored(inode) = node_on(row.name())? else {
                return Err(Refusal::NotHere);
            };
            if !read_row(me.area(), out, inode, inode.row().seq().load()) {
                return Ok(None);
            }
        }
        Behind::Pipe(_) => {
            let pipe = row.pipe().get();
            let bytes = held(pipe.row());
            // Both ends are the same file.
            tell_nameless(out, pipe.index(), file_system::PIPES, FileType::Fifo);
            out.uid().put(row.uid().get());
            out.gid().put(row.gid().get());
            out.size().put(bytes as i64);
        }
        Behind::Terminal => {
            tell_nameless(out, file.index(), file_system::TERMINALS, FileType::Char);
            let device = terminal_device::PTY_MAJOR + row.terminal().get().index() as i32;
            out.device().put(device as u32);
        }
        Behind::Event
        | Behind::Timer
        | Behind::Signals
        | Behind::Epoll
        | Behind::Watching
        | Behind::Process => {
            tell_nameless(out, file.index(), file_system::OTHERS, FileType::Unknown);
        }
        Behind::Socket => {
            const FOR_ALL: u32 = 0o777;
            tell_nameless(out, file.index(), file_system::OTHERS, FileType::Socket);
            out.mode().put(out.mode().get() | FOR_ALL);
            out.uid().put(row.uid().get());
            out.gid().put(row.gid().get());
        }
        Behind::Tty | Behind::Master | Behind::Elsewhere => return Err(Refusal::NotHere),
    }
    Ok(Some(out))
}
/// A file that has no name anywhere. Its number is that of the row at `index`, it has no times, and it belongs to root.
#[inline(always)]
fn tell_nameless(out: &Found, index: u32, system: i32, kind: FileType) {
    const PRIVATE: u32 = 0o600;
    const TYPE: u32 = 16;
    const SYSTEM: u32 = 24;
    out.file().put(1 + index as i32);
    out.mode()
        .put((system as u32) << SYSTEM | (kind as u32) << TYPE | PRIVATE);
    out.uid().put(Uid::ROOT);
    out.gid().put(Gid::ROOT);
    out.links().put(1);
    out.device().put(0);
    out.size().put(0);
    out.accessed().put(0);
    out.modified().put(0);
    out.changed().put(0);
}
/// What a file is open on.
#[inline(always)]
pub fn node_behind(file: &File) -> Result<Node, Refusal> {
    node_on(file.handle())
}
/// The same for whoever changes more than its bytes, with the handle, which knows by which name the file was found.
#[inline(always)]
fn opened_inode(file: &File) -> Result<(HandleId, InodeId), Refusal> {
    let handle = file.handle().get().ok_or(Refusal::NotHere)?;
    Ok((handle, changeable(node_behind(file)?)?))
}
#[inline(always)]
pub fn node_on(handle: &Word<OrZero<HandleId>>) -> Result<Node, Refusal> {
    let handle = handle.get().ok_or(Refusal::NotHere)?.row();
    handle.node().get().ok_or(Refusal::NotHere)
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
            let inode = changeable(find_node(edit.quiet(), question)?)?;
            if inode.row().mode().get().is(FileType::Link) {
                return Err(Errno::ENOTSUP.into());
            }
            set_mode(edit, question.who, inode, mode, ms)?;
            tell_found(*edit, told::ATTRIBUTES, inode, question);
            Ok(())
        })
    })
}
/// `fchmod`
#[unsafe(no_mangle)]
pub extern "C" fn chmod_open(caller: u32, fd: i32, mode: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let ms = host::now(&outside);
    edit(&mut outside, me.worker, |edit| {
        let file = me.file(fd)?;
        Behind::of(file.kind().get()).stored_or(Errno::ESPIPE)?;
        let (handle, inode) = opened_inode(file)?;
        set_mode(edit, Who::of(me.process), inode, mode, ms)?;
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
    if !owns(who, row) {
        return Err(Errno::EPERM.into());
    }
    let old = row.mode().get();
    // Nobody runs a file as a group that its owner isn't in.
    let is_member = who.uid == Uid::ROOT || row.gid().is(who.gid);
    let refused = if is_member { 0 } else { mode_bit::SET_GROUP };
    let new = old.permitting(permissions & !refused);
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
        Behind::of(file.kind().get()).stored_or(Errno::EBADF)?;
        let (handle, inode) = opened_inode(file)?;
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
            let inode = changeable(find_node(edit.quiet(), question)?)?;
            give_times(edit, question.who, inode, new, ms)?;
            tell_found(*edit, new.change(), inode, question);
            Ok(())
        })
    })
}
#[inline(always)]
fn give_times(edit: Edit, who: Who, inode: InodeId, new: NewTimes, ms: f64) -> Result<(), Refusal> {
    let row = inode.row();
    if !owns(who, row) {
        if !new.are_both_now() {
            return Err(Errno::EPERM.into());
        }
        if !who.may(row, row.mode().get(), may::WRITE) {
            return Err(Errno::EACCES.into());
        }
    }
    edit.open(inode);
    let times = Times::take(edit.quiet(), ms);
    edit.set(row.changed(), times.latest);
    if let Some(accessed) = new.accessed(times.now) {
        edit.set(row.accessed(), accessed);
    }
    if let Some(modified) = new.modified(times.now) {
        edit.set(row.modified(), modified);
    }
    dirty_inode(edit, inode);
    Ok(())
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
            let question = given.by(locked.quiet(), me)?;
            match find_node(locked.quiet(), question)? {
                Node::Stored(inode) => may_use(question.who, inode.row(), wanted),
                // The link of a pipe or a terminal, which leads to that itself. TypeScript knows who may use those.
                Node::Computed(file) if follows && proc::is_link(file) => Err(Refusal::NotHere),
                Node::Computed(file) => Ok(proc::may_use(
                    locked.quiet(),
                    question.who.uid,
                    file,
                    wanted,
                )?),
            }
        })
    })
}
#[inline(always)]
fn may_use(who: Who, row: &Inode, wanted: i32) -> Result<(), Refusal> {
    const ANY_RUN: u32 = 0o111;
    let mode = row.mode().get();
    // Root runs a file only when its mode lets somebody run it.
    let runs = wanted & may::SEARCH != 0 && !mode.is(FileType::Dir);
    let is_for_nobody = runs && mode.bits() & ANY_RUN == 0;
    if is_for_nobody || !who.may(row, mode, wanted & (may::READ | may::WRITE | may::SEARCH)) {
        return Err(Errno::EACCES.into());
    }
    Ok(())
}
