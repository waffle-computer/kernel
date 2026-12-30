//! The file from which a process starts its next program. Its name is followed once. Whatever is asked afterwards is asked of the
//! file that was opened, because by then the name, or a link on the way to it, may lead to another one.
//!
//! A start may take long, and a handler of the program may run meanwhile. So the Worker has the file open for itself, and the
//! thread gets it with [`keep_program`] only when another Worker shall read it.
use crate::asks::{self, source_of};
use crate::calls::{AT_CWD, Caller, Given, begin, can_be_path, staged_path};
use crate::ends::release_handle;
use crate::files::{fill_handle, find_goal};
use crate::folder::open_again;
use crate::making::find_for_page;
use crate::path::{Ending, Who, charge_links};
use crate::reads::read_behind;
use abi::layout::{Errno, FileKind, FileType, Wants, may, open_flag, store};
use abi::{Answer, Refusal, Small};
use ground::edit::{Edit, edit};
use ground::free::{Free, Listed, has_free};
use ground::host;
use ground::ids::{HandleId, InodeId, Node};
use ground::lock::{self, Outside, Quiet};
use ground::tables::area::{Area, Loaded, Program, STAGE_BYTES};
use ground::tables::files::FileFlags;
use ground::tables::store::{HandleOwner, OpenedBy};
use ground::word::Named;

/// What is at the path on the stage. Nothing is opened, because most programs are known by what this tells.
#[unsafe(no_mangle)]
pub extern "C" fn find_program(caller: u32, bytes: u32) -> Loaded {
    let (me, mut outside) = begin(caller);
    let given = Given::new(AT_CWD, true, bytes, staged_path(caller));
    let found = lock::with(&mut outside, me.worker, |locked| {
        let (inode, _) = runnable(locked.quiet(), me, given)?;
        Ok(tell(me.area(), inode, None))
    });
    charge_links(&outside, me.area());
    found.into()
}
/// The same, and the Worker has it open from then on, until [`forget_program`].
#[unsafe(no_mangle)]
pub extern "C" fn open_program(caller: u32, bytes: u32, ahead: bool) -> Loaded {
    let (me, mut outside) = begin(caller);
    let opened = edit(&mut outside, me.worker, |edit| {
        let (inode, name) = if ahead {
            (for_worker(edit.quiet(), me, bytes)?, OpenedBy::UNKNOWN)
        } else {
            let given = Given::new(AT_CWD, true, bytes, staged_path(caller));
            runnable(edit.quiet(), me, given)?
        };
        let handle = open_for(edit, inode, name, HandleOwner::Worker(me.worker))?;
        Ok(tell(me.area(), inode, Some(handle)))
    });
    charge_links(&outside, me.area());
    opened.into()
}
/// A hint from the page has no process, working directory or right to start a program. A real start
/// still checks execute permission. Leave files that have yet to arrive to whoever starts them.
#[inline(always)]
fn for_worker(quiet: Quiet, me: Caller, bytes: u32) -> Result<InodeId, Refusal> {
    // Leave the last handle for a real start.
    if !has_free::<HandleId>(quiet, 2) {
        return Err(Errno::ENFILE.into());
    }
    can_be_path(bytes)?;
    let Node::Stored(inode) = find_for_page(quiet, me, bytes, true)? else {
        return Err(Errno::EACCES.into());
    };
    if !inode.row().mode().get().is(FileType::File) || !inode.row().aux().is(0) {
        return Err(Errno::EACCES.into());
    }
    Ok(inode)
}
/// The program at a path, and by which name it is found. Whoever may execute a file needs no right to read it.
#[inline(always)]
fn runnable(quiet: Quiet, me: Caller, given: Given) -> Result<(InodeId, OpenedBy), Refusal> {
    const ANYBODY: u32 = 0o111;
    let goal = find_goal(quiet, given.by(quiet, me)?)?;
    let Ending::File(Node::Stored(inode)) = goal.ending() else {
        // Nothing in `/proc` is a program, and neither is what has no name.
        return Err(Errno::EACCES.into());
    };
    let (row, mode) = (inode.row(), inode.row().mode().get());
    let is_program = mode.is(FileType::File) && mode.bits() & ANYBODY != 0;
    if is_program && Who::of(me.process).may(row, mode, may::SEARCH) {
        Ok((inode, goal.name()))
    } else {
        Err(Errno::EACCES.into())
    }
}
#[inline(always)]
fn open_for(
    edit: Edit,
    inode: InodeId,
    name: OpenedBy,
    owner: HandleOwner,
) -> Result<HandleId, Errno> {
    let handle: Free<HandleId> = Free::find(edit.quiet()).ok_or(Errno::ENFILE)?;
    let (row, behind) = (inode.row(), handle.id.row());
    let mut notes = edit.notes();
    let taking = handle.note(&mut notes);
    let opened = notes.note(behind.node());
    let opens = notes.note(row.opens());
    let marked = notes.mark();
    taking.take(marked);
    fill_handle(marked, handle.fresh(), name, open_flag::PATH, owner);
    marked.put(opened, Some(Node::Stored(inode)));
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
    let source = source_of(inode);
    to.is_elsewhere().put(source.is_some());
    if let Some(source) = source {
        to.source().take(source);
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
    let handle = HandleId::from_word(handle)
        .filter(|id| id.number() < HandleId::count())
        .ok_or(Errno::EBADF)?;
    match handle.row().node().get().ok_or(Errno::EBADF)? {
        Node::Stored(inode) => Ok((handle, inode)),
        Node::Computed(_) => Err(Errno::EBADF.into()),
    }
}
/// How many bytes are on the stage, which has room for fewer than 2³¹.
struct Brought(u32);
impl Small for Brought {
    #[inline(always)]
    fn small(self) -> u32 {
        self.0
    }
}
/// Brings up to `bytes` from `position` on to the stage, and answers how many. 0 at the end. Contents that are elsewhere come first.
#[unsafe(no_mangle)]
pub extern "C" fn read_program(caller: u32, handle: i32, position: f64, bytes: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    crate::mappings::access::begin_step(me.area());
    read(&mut outside, me, handle, position, bytes).into()
}
#[inline(always)]
fn read(
    outside: &mut Outside,
    me: Caller,
    handle: i32,
    position: f64,
    bytes: u32,
) -> Result<Brought, Refusal> {
    let (handle, inode) = opened(handle)?;
    if inode.row().aux().is(0) {
        return read_behind(outside, me, handle, position, bytes).map(Brought);
    }
    let program = lock::with(outside, me.worker, |_| {
        if inode.row().aux().is(0) {
            // They have just come.
            return Err(Refusal::Busy);
        }
        asks::contents(me.area(), inode, Wants::ToRead).unpack()
    })?;
    let bytes = bytes.min(STAGE_BYTES);
    let size = host::show(outside, program, position, bytes);
    Ok(Brought((size - position).max(0.0).min(bytes as f64) as u32))
}
/// The thread has this very file open too, so that another Worker can read it. The job that starts the program takes it over.
#[unsafe(no_mangle)]
pub extern "C" fn keep_program(caller: u32, handle: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    edit(&mut outside, me.worker, |edit| {
        let (opened, inode) = opened(handle)?;
        let file = open_again(
            edit,
            me,
            Node::Stored(inode),
            opened.row().opened_by().get(),
            open_flag::PATH,
            FileKind::Regular,
            FileFlags::TO_RUN,
        )?;
        edit.set(me.thread.uses(), Some(file));
        Ok(())
    })
    .into()
}
/// The Worker closes it.
#[unsafe(no_mangle)]
pub extern "C" fn forget_program(caller: u32, handle: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        // A close can commit and then throw while waking a waiter. By the retry even a
        // computed file may have this number, so check the owner before dispatching.
        let id = HandleId::from_word(handle).ok_or(Errno::EBADF)?;
        if !id.row().owner().is(HandleOwner::Worker(me.worker)) {
            return Err(Refusal::from(Errno::EBADF));
        }
        let (handle, _) = opened(handle)?;
        release_handle(locked, Some(handle));
        Ok(())
    })
    .into()
}
