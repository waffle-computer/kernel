//! Where a process works: `chdir` and `fchdir`. It has that directory open, so nobody gets the row while it works there.
use crate::calls::{AT_CWD, Caller, Given, begin, inode_of, staged_path, with_paths};
use crate::files::{Dropped, find, free_file};
use crate::path::Who;
use crate::stat::Head64;
use abi::layout::{Errno, FileKind, FileType, access, may, open_flag};
use abi::{Answer, Refusal};
use core::arch::wasm32::v128;
use ground::Cut;
use ground::edit::{Edit, edit};
use ground::free::Free;
use ground::ids::{FileId, HandleId, InodeId};
use ground::tables::files::{Descriptor, File, FileFlags};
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
            let inode = find(edit.quiet(), question)?;
            work_in(edit, me, inode)
        })
    })
}
/// The same for a call that JavaScript makes, with the path on the stage.
#[unsafe(no_mangle)]
pub extern "C" fn chdir_staged(caller: u32, bytes: u32) -> Answer {
    const UNUSED: i32 = 0;
    let Head64(a, b, c, d) = staged_path(caller);
    chdir(caller, UNUSED, UNUSED, bytes, a, b, c, d)
}
#[unsafe(no_mangle)]
pub extern "C" fn fchdir(caller: u32, fd: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    edit(&mut outside, me.worker, |edit| {
        let inode = inode_of(me.directory(fd).ok_or(Errno::EBADF)?)?;
        work_in(edit, me, inode)
    })
    .into()
}
/// The page's process begins. It works in the root directory, and has that open at the first descriptor after the usual three. The
/// programs that it starts get both.
#[unsafe(no_mangle)]
pub extern "C" fn settle_in(caller: u32) -> Answer {
    const AFTER_THE_USUAL: u32 = 3;
    let (me, mut outside) = begin(caller);
    edit(&mut outside, me.worker, |edit| {
        work_in(edit, me, InodeId::ROOT)?;
        let root = open_directory(edit, me, InodeId::ROOT, open_flag::READ)?;
        let place = me.process.fds().at(AFTER_THE_USUAL);
        edit.set(place, Some(Descriptor::new(root, false).of_host()));
        edit.set(me.process.fd_high(), AFTER_THE_USUAL + 1);
        Ok::<_, Refusal>(())
    })
    .into()
}
/// That takes the right to search the directory, not to list it.
#[inline(always)]
fn work_in(edit: Edit, me: Caller, inode: InodeId) -> Result<(), Refusal> {
    let (row, mode) = (inode.row(), inode.row().mode().get());
    if !mode.is(FileType::Dir) {
        return Err(Errno::ENOTDIR.into());
    }
    if !Who::of(me.process).may(row, mode, may::SEARCH) {
        return Err(Errno::EACCES.into());
    }
    let cwd = me.process.cwd();
    let old = cwd
        .get()
        .map(|old| Dropped::of(edit.quiet(), old))
        .transpose()?;
    let file = open_directory(edit, me, inode, open_flag::DIRECTORY | open_flag::PATH)?;
    edit.set(cwd, Some(file));
    if let Some(old) = old {
        old.go(&mut edit.notes());
    }
    Ok(())
}
/// The open file is for one place, which the caller fills. `flags` are the store's.
#[inline(always)]
fn open_directory(edit: Edit, me: Caller, inode: InodeId, flags: i32) -> Result<FileId, Errno> {
    let quiet = edit.quiet();
    let file = free_file(quiet, me).ok_or(Errno::ENFILE)?;
    let handle: Free<HandleId> = Free::find(quiet).ok_or(Errno::ENFILE)?;
    let row = inode.row();
    let (to, behind) = (file.id(), handle.id.row());
    let mut notes = edit.notes();
    let taking = handle.note(&mut notes);
    let opened = notes.note(behind.inode());
    let opens = notes.note(row.opens());
    let kind = notes.note(to.row().kind());
    let marked = notes.mark();
    taking.take(marked);
    let new = handle.fresh();
    marked.fill(new.field(Handle::flags), flags);
    marked.fill(new.field(Handle::owner), Some(to));
    marked.fill(new.field(Handle::flock), 0);
    marked.fill(new.field(Handle::dir_at), 0);
    marked.fill(new.field(Handle::position), 0.0);
    marked.put(opened, Some(inode));
    marked.put(opens, opens.get() + 1);
    marked.fill(file.field(File::refs), 1);
    marked.fill(
        file.field(File::flags),
        FileFlags::new(0, access::READ, false),
    );
    marked.fill(file.field(File::handle), Some(handle.id));
    marked.fill(file.field(File::aux), 0);
    marked.fill(file.field(File::mark), 0);
    marked.put(kind, FileKind::Directory);
    marked.fill(global::file_hint(), to.next());
    Ok(to)
}
