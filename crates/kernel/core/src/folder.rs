//! Where a process works: `chdir` and `fchdir`. It has that directory open, so nobody gets the row while it works there.
use crate::calls::{AT_CWD, Caller, Given, begin, node_of, with_paths};
use crate::ends::{can_drop_alone, drop_file};
use crate::files::{find_node, free_file};
use crate::path::Who;
use crate::proc;
use crate::stat::Head64;
use abi::layout::{Errno, FileKind, FileType, access, may, open_flag};
use abi::{Answer, Refusal};
use core::arch::wasm32::v128;
use ground::edit::{Edit, edit};
use ground::free::Free;
use ground::ids::{HandleId, Node};
use ground::lock::Quiet;
use ground::tables::files::{File, FileFlags};
use ground::tables::global;
use ground::tables::store::Handle;

#[unsafe(no_mangle)]
pub extern "C" fn chdir(
    caller: u32,
    _: i32,
    _: i32,
    bytes: u32,
    a: v128,
    b: v128,
    c: v128,
    d: v128,
) -> Answer {
    let given = Given::new(AT_CWD, true, bytes, Head64(a, b, c, d));
    with_paths(caller, |outside, me| {
        edit(outside, me.worker, |edit| {
            let question = given.by(edit.quiet(), me)?;
            let node = find_node(edit.quiet(), question)?;
            work_in(edit, me, node)
        })
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn fchdir(caller: u32, fd: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    edit(&mut outside, me.worker, |edit| {
        let node = node_of(me.directory(fd).ok_or(Errno::EBADF)?)?;
        work_in(edit, me, node)
    })
    .into()
}
/// That takes the right to search the directory, not to list it.
#[inline(always)]
fn work_in(edit: Edit, me: Caller, node: Node) -> Result<(), Refusal> {
    const AS_DIRECTORY: i32 = open_flag::DIRECTORY | open_flag::PATH;
    let quiet = edit.quiet();
    can_work_in(quiet, me, node)?;
    let file = free_file(quiet, me).ok_or(Errno::ENFILE)?;
    let handle: Free<HandleId> = Free::find(quiet).ok_or(Errno::ENFILE)?;
    let cwd = me.process.cwd();
    let old = cwd.get();
    if !old.is_none_or(|old| can_drop_alone(quiet, old)) {
        return Err(Refusal::NotHere);
    }

    let (to, behind) = (file.id(), handle.id.row());
    let mut notes = edit.notes();
    let taking = handle.note(&mut notes);
    let opened = notes.note(behind.node());
    let kind = notes.note(to.row().kind());
    let place = notes.note(cwd);
    let marked = notes.mark();
    taking.take(marked);
    let new = handle.fresh();
    marked.fill(new.field(Handle::flags), AS_DIRECTORY);
    marked.fill(new.field(Handle::owner), Some(to));
    marked.fill(new.field(Handle::flock), 0);
    marked.fill(new.field(Handle::dir_at), 0);
    marked.fill(new.field(Handle::position), 0.0);
    marked.put(opened, Some(node));
    marked.fill(file.field(File::refs), 1);
    marked.fill(
        file.field(File::flags),
        FileFlags::new(0, access::READ, false),
    );
    marked.fill(file.field(File::handle), Some(handle.id));
    marked.fill(file.field(File::aux), 0);
    marked.fill(file.field(File::mark), 0);
    marked.put(kind, FileKind::Directory);
    marked.put(place, Some(to));
    marked.fill(global::file_hint(), to.next());
    // One of `/proc` has no row that counts.
    if let Node::Stored(inode) = node {
        edit.add(inode.row().opens(), 1);
    }
    if let Some(old) = old {
        drop_file(*edit, old);
    }
    Ok(())
}
/// It has to be a directory that this process may search.
#[inline(always)]
fn can_work_in(quiet: Quiet, me: Caller, node: Node) -> Result<(), Errno> {
    let who = Who::of(me.process);
    let inode = match node {
        Node::Stored(inode) => inode.row(),
        Node::Computed(file) if proc::is_directory(file) => {
            return proc::may_search(quiet, who.uid, file);
        }
        Node::Computed(_) => return Err(Errno::ENOTDIR),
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
