//! The file from which a process starts its next program. Its name is followed once. Whatever is asked afterwards is asked of the
//! file that was opened, because by then the name, or a link on the way to it, may lead to another one.
//!
//! A start may take long, and a handler of the program may run meanwhile. So the Worker has the file open for itself, and the
//! thread gets it with [`keep_program`] only when another Worker shall read it.
use crate::calls::{AT_CWD, Caller, Given, begin, staged_path};
use crate::ends::{can_drop, drop_use, release_handle};
use crate::files::{fill_handle, find, is_leaving, is_watched};
use crate::folder::open_again;
use crate::path::{Who, charge_links};
use crate::reads::read_behind;
use abi::layout::{Errno, FileKind, FileType, may, open_flag, store};
use abi::{Answer, Refusal, Small};
use ground::edit::{Edit, edit};
use ground::free::Free;
use ground::ids::{EntryId, HandleId, InodeId};
use ground::lock::{self, Quiet};
use ground::tables::area::{Area, Loaded, Program};
use ground::tables::files::FileFlags;
use ground::tables::store::HandleOwner;
use ground::word::Named;

/// What is at the path on the stage. Nothing is opened, because most programs are known by what this tells.
#[unsafe(no_mangle)]
pub extern "C" fn find_program(caller: u32, bytes: u32) -> Loaded {
    let (me, mut outside) = begin(caller);
    let given = Given::new(AT_CWD, true, bytes, staged_path(caller));
    let found = lock::with(&mut outside, me.worker, |locked| {
        let inode = runnable(locked.quiet(), me, given)?;
        Ok(tell(me.area(), inode, None))
    });
    charge_links(&outside, me.area());
    found.into()
}
/// The same, and the Worker has it open from then on, until [`forget_program`].
#[unsafe(no_mangle)]
pub extern "C" fn open_program(caller: u32, bytes: u32) -> Loaded {
    let (me, mut outside) = begin(caller);
    let given = Given::new(AT_CWD, true, bytes, staged_path(caller));
    let opened = edit(&mut outside, me.worker, |edit| {
        // Whoever watches files wants to hear of it.
        if is_watched() {
            return Err(Refusal::NotHere);
        }
        let inode = runnable(edit.quiet(), me, given)?;
        let handle = open_for(edit, inode, HandleOwner::Worker(me.worker))?;
        Ok(tell(me.area(), inode, Some(handle)))
    });
    charge_links(&outside, me.area());
    opened.into()
}
/// Whoever may execute a file needs no right to read it.
#[inline(always)]
fn runnable(quiet: Quiet, me: Caller, given: Given) -> Result<InodeId, Refusal> {
    const ANYBODY: u32 = 0o111;
    let inode = find(quiet, given.by(quiet, me)?)?;
    let (row, mode) = (inode.row(), inode.row().mode().get());
    let is_program = mode.is(FileType::File) && mode.bits() & ANYBODY != 0;
    if is_program && Who::of(me.process).may(row, mode, may::SEARCH) {
        Ok(inode)
    } else {
        Err(Errno::EACCES.into())
    }
}
#[inline(always)]
fn open_for(edit: Edit, inode: InodeId, owner: HandleOwner) -> Result<HandleId, Errno> {
    let handle: Free<HandleId> = Free::find(edit.quiet()).ok_or(Errno::ENFILE)?;
    let (row, behind) = (inode.row(), handle.id.row());
    let mut notes = edit.notes();
    let taking = handle.note(&mut notes);
    let opened = notes.note(behind.inode());
    let opens = notes.note(row.opens());
    let marked = notes.mark();
    taking.take(marked);
    fill_handle(marked, handle.fresh(), open_flag::PATH, owner);
    marked.put(opened, Some(inode));
    marked.put(opens, opens.get() + 1);
    Ok(handle.id)
}
#[inline(always)]
fn tell(area: &Area, inode: InodeId, handle: Option<HandleId>) -> &Program {
    let (row, to) = (inode.row(), area.program());
    to.contents().put(row.contents().get());
    to.size().put(row.size().get());
    to.volume().put(row.volume().get());
    to.file().put(row.file().get() & !store::ON_DISK);
    to.inode().put(Some(inode));
    to.handle().put(handle);
    let source = EntryId::from_word(row.aux().get());
    to.is_elsewhere().put(source.is_some());
    if let Some(source) = source {
        let words = to.source();
        words.take(source.piece().bytes().part(0, words.len()));
    }
    to
}

/// What the file is by now that this Worker has open as `handle`.
#[unsafe(no_mangle)]
pub extern "C" fn opened_program(caller: u32, handle: i32) -> Loaded {
    let (me, mut outside) = begin(caller);
    let told = lock::with(&mut outside, me.worker, |_| {
        let (handle, inode) = opened(handle)?;
        Ok(tell(me.area(), inode, Some(handle)))
    });
    told.into()
}
#[inline(always)]
fn opened(handle: i32) -> Result<(HandleId, InodeId), Refusal> {
    let handle = HandleId::from_word(handle).ok_or(Errno::EBADF)?;
    let inode = handle.row().inode().get().ok_or(Errno::EBADF)?;
    // One of `/proc` has no row.
    if inode.is_computed() {
        return Err(Refusal::NotHere);
    }
    Ok((handle, inode))
}
/// How many bytes are on the stage, which has room for fewer than 2³¹.
struct Brought(u32);
impl Small for Brought {
    #[inline(always)]
    fn small(self) -> u32 {
        self.0
    }
}
/// Brings up to `bytes` from `position` on to the stage, and answers how many. 0 at the end.
#[unsafe(no_mangle)]
pub extern "C" fn read_program(caller: u32, handle: i32, position: f64, bytes: u32) -> Answer {
    let (me, _) = begin(caller);
    read(me, handle, position, bytes).into()
}
#[inline(always)]
fn read(me: Caller, handle: i32, position: f64, bytes: u32) -> Result<Brought, Refusal> {
    let (handle, inode) = opened(handle)?;
    // Its pages say nothing yet.
    if !inode.row().aux().is(0) {
        return Err(Refusal::NotHere);
    }
    read_behind(me, handle, position, bytes).map(Brought)
}
/// The thread has this very file open too, so that another Worker can read it. The job that starts the program takes it over.
#[unsafe(no_mangle)]
pub extern "C" fn keep_program(caller: u32, handle: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    edit(&mut outside, me.worker, |edit| {
        let (_, inode) = opened(handle)?;
        let kept = me.thread.uses();
        // An exception has ended an earlier call of the thread.
        if !can_drop(edit.quiet(), kept.get()) {
            return Err(Refusal::NotHere);
        }
        drop_use(*edit, me.thread, kept);
        let file = open_again(
            edit,
            me,
            inode,
            open_flag::PATH,
            FileKind::Regular,
            FileFlags::TO_RUN,
        )?;
        edit.set(kept, Some(file));
        Ok(())
    })
    .into()
}
/// The Worker closes it.
#[unsafe(no_mangle)]
pub extern "C" fn forget_program(caller: u32, handle: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let (handle, inode) = opened(handle)?;
        // One that nobody else has or names has pages to free, or goes back to the disk Worker.
        if is_watched() || inode.row().opens().is(1) && is_leaving(inode.row()) {
            return Err(Refusal::NotHere);
        }
        release_handle(locked, Some(handle));
        Ok(())
    })
    .into()
}
