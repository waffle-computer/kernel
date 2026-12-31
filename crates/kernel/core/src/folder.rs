//! Where a process works: `chdir` and `fchdir`. It has that directory open, so nobody gets the row while it works there.
use crate::calls::{AT_CWD, Caller, Given, begin, node_of, staged_path, with_paths};
use crate::ends::drop_file;
use crate::files::{fill, find_goal, free_descriptor, free_file};
use crate::path::{Ending, Who};
use crate::proc;
use crate::stat::Head64;
use abi::layout::{Errno, FileKind, FileType, access, may, open_flag};
use abi::{Answer, Refusal};
use core::arch::wasm32::v128;
use ground::edit::{Edit, edit};
use ground::free::Free;
use ground::ids::{Fd, FileId, HandleId, Node};
use ground::lock::Quiet;
use ground::tables::files::{Descriptor, FileFlags};
use ground::tables::global;
use ground::tables::store::OpenedBy;

/// What a directory is open for where a process works.
pub const READABLE: FileFlags = FileFlags::new(0, access::READ, false);

#[unsafe(no_mangle)]
pub extern "C" fn chdir(
    caller: u32,
    directory: i32,
    _: i32,
    bytes: u32,
    a: v128,
    b: v128,
    c: v128,
    d: v128,
) -> Answer {
    let given = Given::new(directory, true, bytes, Head64(a, b, c, d));
    with_paths(caller, |outside, me| {
        edit(outside, me.worker, |edit| {
            let question = given.by(edit.quiet(), me)?;
            match find_goal(edit.quiet(), question)?.ending() {
                Ending::File(node) => work_in(edit, me, node),
                Ending::Nameless(_) => Err(Errno::ENOTDIR.into()),
            }
        })
    })
}
/// The same for a call that JavaScript makes, with the path on the stage.
#[unsafe(no_mangle)]
pub extern "C" fn chdir_staged(caller: u32, bytes: u32) -> Answer {
    const UNUSED: i32 = 0;
    let Head64(a, b, c, d) = staged_path(caller);
    chdir(caller, AT_CWD, UNUSED, bytes, a, b, c, d)
}
#[unsafe(no_mangle)]
pub extern "C" fn fchdir(caller: u32, fd: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    edit(&mut outside, me.worker, |edit| {
        let node = node_of(Some(edit.quiet()), me.directory(fd).ok_or(Errno::EBADF)?)?;
        work_in(edit, me, node)
    })
    .into()
}
/// The page's process begins. It works in the root directory, and has that open at the first descriptor after the usual three. The
/// programs that it starts get both.
#[unsafe(no_mangle)]
pub extern "C" fn settle_in(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    edit(&mut outside, me.worker, |edit| {
        work_in(edit, me, Node::ROOT)?;
        have_root(edit, me)
    })
    .into()
}
/// A program begins that finds its files through the directories that the host has opened. Whoever has started it may have closed the
/// root directory, or put a file of its own there.
#[unsafe(no_mangle)]
pub extern "C" fn open_root(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    edit(&mut outside, me.worker, |edit| have_root(edit, me)).into()
}
/// Libraries look for it from the first descriptor after the usual three on, up to the first number that is free. So unless they find
/// it on that way, it comes to that number, and what the program was given stays where it is.
#[inline(always)]
fn have_root(edit: Edit, me: Caller) -> Result<(), Refusal> {
    const AFTER_THE_USUAL: u32 = 3;
    let high = me.process.fd_high();
    let free = free_descriptor(edit.quiet(), me, AFTER_THE_USUAL);
    if me.has_of_host(AFTER_THE_USUAL..free.map_or(high.get(), Fd::index)) {
        return Ok(());
    }
    let place = free.ok_or(Errno::EMFILE)?;
    let root = open_again(
        edit,
        me,
        Node::ROOT,
        OpenedBy::UNKNOWN,
        open_flag::READ,
        FileKind::Directory,
        READABLE,
    )?;
    let root = Descriptor::new(root, false).of_host();
    edit.set(me.place(place), Some(root));
    if place.index() >= high.get() {
        edit.set(high, place.index() + 1);
    }
    Ok(())
}
/// That takes the right to search the directory, not to list it.
#[inline(always)]
fn work_in(edit: Edit, me: Caller, node: Node) -> Result<(), Refusal> {
    let quiet = edit.quiet();
    can_work_in(quiet, me, node)?;
    let flags = open_flag::DIRECTORY | open_flag::PATH;
    let name = OpenedBy::UNKNOWN;
    let file = open_again(edit, me, node, name, flags, FileKind::Directory, READABLE)?;
    work_at(edit, me, file);
    Ok(())
}
/// It works in the directory that is open here, and has nothing more to do with the one before.
#[inline(always)]
pub fn work_at(edit: Edit, me: Caller, file: FileId) {
    let cwd = me.process.cwd();
    let old = cwd.get();
    edit.set(cwd, Some(file));
    if let Some(old) = old {
        drop_file(*edit, old);
    }
}
/// It has to be a directory that this process may search.
#[inline(always)]
fn can_work_in(quiet: Quiet, me: Caller, node: Node) -> Result<(), Errno> {
    let who = Who::of(me.process);
    let inode = match node {
        Node::Stored(inode) => inode.row(),
        Node::Computed(file) => return proc::may_search(quiet, who.uid, file),
    };
    let mode = inode.mode().get();
    if !mode.is(FileType::Dir) {
        return Err(Errno::ENOTDIR);
    }
    if !who.may(inode, mode, may::SEARCH) {
        return Err(Errno::EACCES);
    }
    Ok(())
}
/// Another open file on what somebody has found or open. It is for one place, which the caller fills. `flags` are the store's, and
/// `own` those of the open file.
#[inline(always)]
pub fn open_again(
    edit: Edit,
    me: Caller,
    node: Node,
    name: OpenedBy,
    flags: i32,
    kind: FileKind,
    own: FileFlags,
) -> Result<FileId, Errno> {
    const NO_DEVICE: i32 = 0;
    let quiet = edit.quiet();
    let file = free_file(quiet, me).ok_or(Errno::ENFILE)?;
    let handle: Free<HandleId> = Free::find(quiet).ok_or(Errno::ENFILE)?;
    let to = file.id();
    let mut notes = edit.notes();
    let taking = handle.note(&mut notes);
    let opened = notes.note(handle.id.row().node());
    let file_kind = notes.note(to.row().kind());
    let marked = notes.mark();
    taking.take(marked);
    fill(marked, file, handle, name, own, flags, NO_DEVICE);
    marked.put(opened, Some(node));
    marked.put(file_kind, kind);
    marked.fill(global::file_hint(), to.next());
    // One of `/proc` has no row that counts.
    if let Node::Stored(inode) = node {
        edit.add(inode.row().opens(), 1);
    }
    Ok(to)
}
