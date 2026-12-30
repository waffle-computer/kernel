//! FIFOs. The name is a file of the store, and the bytes are in a pipe, which is there as long as somebody has the FIFO open.
//!
//! Opening one may have to wait, so it takes two steps. [`attach`] is part of the change that opens the file: the open file, the
//! handle and the count of readers or writers come to be together. [`meet`] lets those go on who waited for this end, and waits
//! until somebody has opened the other one. Whoever opens a file for a program needs both.
use crate::calls::{Caller, begin};
use crate::ends::drop_use;
use crate::files::bind;
use crate::pipes::{self, End, add_writer, close_end, kept_from, new_pipe_apart};
use crate::ready::Lists;
use crate::waits::{wait_on, wake_waiters};
use abi::layout::{Errno, FileKind};
use abi::questions::{Ready, Want};
use abi::{Refusal, Reply, Stop};
use ground::free::Fresh;
use ground::ids::{FifoId, FileId, InodeId, Node, PipeId, Slot};
use ground::lock::{self, Locked, Quiet};
use ground::tables::fifos::Fifo;
use ground::tables::files::File;
use ground::tables::processes::Process;

// Opening

/// The first step. `file` was opened on the name of a FIFO in the same change, by or for `process`, and says how. It becomes an end
/// of the FIFO's pipe, or both. What this has changed when it fails is taken back with the rest.
#[inline(never)]
pub fn attach(me: Locked, process: &Process, file: FileId) -> Result<(), Errno> {
    let row = file.row();
    let flags = row.flags().get();
    let (reads, writes) = (flags.may_read(), flags.may_write());
    if !reads && !writes {
        return Err(Errno::EINVAL);
    }
    let handle = row.handle().get();
    let node = handle.and_then(|handle| handle.row().node().get());
    let Some(Node::Stored(inode)) = node else {
        return Err(Errno::EBADF);
    };
    let there = find(me.quiet(), inode);
    let nobody_reads = there.is_none_or(|fifo| pipe_of(fifo).row().readers().is(0));
    if writes && !reads && flags.is_nonblocking() && nobody_reads {
        return Err(Errno::ENXIO);
    }
    let id = match there {
        Some(fifo) => fifo,
        None => create(me, process, inode)?,
    };
    let fifo = id.row();
    let pipe = pipe_of(id).row();
    let (opens, ends) = if writes {
        (fifo.reader_opens().get(), pipe.readers())
    } else {
        (fifo.writer_opens().get(), pipe.writers())
    };
    // Whoever opens both ends has met somebody: itself.
    let has_met = reads && writes || !ends.is(0);
    if reads {
        me.add(pipe.readers(), 1);
        me.set(
            fifo.reader_opens(),
            fifo.reader_opens().get().wrapping_add(1),
        );
    }
    if writes {
        add_writer(me, pipe_of(id));
        me.set(
            fifo.writer_opens(),
            fifo.writer_opens().get().wrapping_add(1),
        );
    }
    me.set(row.kind(), FileKind::Fifo);
    me.set(row.fifo(), id);
    me.set(row.name(), handle);
    me.set(row.others(), opens.wrapping_sub(has_met as u32));
    Ok(())
}
/// Nobody has it open yet.
#[inline(always)]
fn create(me: Locked, process: &Process, inode: InodeId) -> Result<FifoId, Errno> {
    let new = free_fifo(me.quiet()).ok_or(Errno::ENFILE)?;
    let pipe = new_pipe_apart(me, kept_from(process), 0).ok_or(Errno::ENFILE)?;
    me.fill(new.field(Fifo::pipe), pipe);
    me.set(new.id().row().inode(), Some(inode));
    Ok(new.id())
}
#[inline(always)]
fn find(_: Quiet, inode: InodeId) -> Option<FifoId> {
    FifoId::first(FifoId::MOST).find(|fifo| fifo.row().inode().is(Some(inode)))
}
#[inline(always)]
fn free_fifo(quiet: Quiet) -> Option<Fresh<FifoId>> {
    FifoId::first(FifoId::MOST).find_map(|fifo| Fresh::of(quiet, fifo))
}
#[inline(always)]
fn pipe_of(fifo: FifoId) -> PipeId {
    fifo.row().pipe().get()
}

/// The second step, made again after each wait: `slot` waits until somebody has opened the other end of `file`, a FIFO that was
/// opened just now. With `O_NONBLOCK` it only lets others go on.
#[inline(always)]
pub fn meet(me: Locked, slot: Slot, file: FileId) -> Result<(), Stop> {
    let row = file.row();
    let flags = row.flags().get();
    let fifo = row.fifo().get().row();
    if flags.may_read() {
        wake_waiters(me, fifo.want_reader());
    }
    if flags.may_write() {
        wake_waiters(me, fifo.want_writer());
    }
    if flags.is_nonblocking() || has_met(row) {
        return Ok(());
    }
    let others = if flags.may_write() {
        fifo.want_reader()
    } else {
        fifo.want_writer()
    };
    Err(Stop::NotYet(wait_on(me, slot, others)))
}
/// Whether somebody has had the other end open since this one was opened, or had it then.
#[inline(always)]
fn has_met(row: &File) -> bool {
    let fifo = row.fifo().get().row();
    let opens = if row.flags().get().may_write() {
        fifo.reader_opens()
    } else {
        fifo.writer_opens()
    };
    opens.get() != row.others().get()
}

/// The second step of an `open` that has said `open_has::HALF`. The answer is the descriptor.
///
/// Until now the thread has kept the open file, as a call that waits does, and the process has no descriptor for it. So nobody can
/// close it, a child doesn't get it, and it closes when the thread leaves for another program. On Linux it is the same.
///
/// The thread lets go of the file when the call is over, whatever came out. A handler that ran meanwhile has done so already. The
/// whole `open` begins anew then, and this says `NotHere`.
#[unsafe(no_mangle)]
pub extern "C" fn finish_open(caller: u32, closes_with_exec: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let file = me.thread.uses().get().ok_or(Refusal::NotHere)?;
        meet(locked, me.slot, file)?;
        // Another thread may have taken the last one meanwhile. Then nobody is woken either.
        let fd = bind(locked, me, file, closes_with_exec != 0)?;
        Ok::<u32, Stop>(fd.index())
    })
    .into()
}
/// The same for a child that `posix_spawn` makes. Nothing runs in it yet, so the thread `waiter` of its parent waits, and this lets
/// go of the file.
#[unsafe(no_mangle)]
pub extern "C" fn finish_open_for(waiter: u32, child: u32, closes_with_exec: u32) -> Reply {
    let (waiter, mut outside) = begin(waiter);
    let child = Caller::of(child);
    lock::with(&mut outside, waiter.worker, |locked| {
        let kept = child.thread.uses();
        // A child has no handler that could restart the open. The parent needs an errno.
        let file = kept.get().ok_or(Errno::EBADF)?;
        meet(locked, waiter.slot, file)?;
        let fd = bind(locked, child, file, closes_with_exec != 0)?;
        drop_use(locked, child.thread, kept);
        Ok::<u32, Stop>(fd.index())
    })
    .into()
}

// Using and closing

/// The pipe of an open FIFO.
#[inline(always)]
pub fn pipe_behind(row: &File) -> PipeId {
    pipe_of(row.fifo().get())
}
/// What it is ready for. As on Linux, nobody has hung up before there was a writer.
#[inline(always)]
pub fn readiness(me: Locked, row: &File, want: Want) -> Ready {
    let pipe = pipe_behind(row);
    let flags = row.flags().get();
    let can_read = want.reads() && flags.may_read() && pipes::has_bytes(pipe);
    let can_write = want.writes() && flags.may_write() && pipes::has_room(me, pipe);
    let is_over = flags.may_read() && pipes::is_over(pipe) && has_met(row);
    let is_broken = flags.may_write() && pipes::is_broken(pipe);
    let ready = Ready::READ.only_if(can_read);
    let ready = ready.and(Ready::WRITE.only_if(can_write));
    let ready = ready.and(Ready::HANGUP.only_if(is_over));
    ready.and(Ready::ERROR.only_if(is_broken))
}
/// The lists that tell of it. Whoever has both ends open is on two.
#[inline(always)]
pub fn lists_of(me: Locked, row: &File) -> Lists {
    let pipe = pipe_behind(row);
    let flags = row.flags().get();
    [
        flags.may_read().then(|| pipe.row().read_wait()),
        flags.may_write().then(|| pipes::wait_for_room(me, pipe)),
    ]
}
/// The last one has closed this open file. When nobody else has the FIFO open, what was not read is gone, and the next one finds it
/// empty.
pub fn closed(me: Locked, file: FileId) {
    let row = file.row();
    let flags = row.flags().get();
    let fifo = row.fifo().get();
    let pipe = pipe_of(fifo);
    if flags.may_read() {
        close_end(me, pipe, End::Read);
    }
    if flags.may_write() {
        close_end(me, pipe, End::Write);
    }
    if !pipe.row().is_used().get() {
        me.set(fifo.row().inode(), None);
    }
}
