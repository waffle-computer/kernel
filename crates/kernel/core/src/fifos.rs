//! FIFOs. The name is a file of the store, and the bytes are in a pipe, which is there as long as somebody has the FIFO open.
//!
//! Opening one may have to wait, so it takes two steps. [`attach`] is part of the change that opens the file: the descriptor, the
//! handle and the count of readers or writers come to be together. [`meet`] lets those go on who waited for this end, and waits
//! until somebody has opened the other one. Whoever opens a file for a program needs both.
use crate::calls::{Caller, begin};
use crate::pipes::{self, End, close_end, free_pipe};
use crate::waits::{wait_on, wake_waiters};
use abi::layout::{Errno, FileKind};
use abi::{Answer, Refusal, Reply, Stop};
use ground::free::Fresh;
use ground::ids::{Fd, FifoId, FileId, InodeId, PipeId, Slot};
use ground::lock::{self, Locked, Quiet};
use ground::tables::fifos::Fifo;
use ground::tables::files::{Descriptor, File};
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
    let inode = handle.and_then(|handle| handle.row().inode().get());
    let inode = inode.ok_or(Errno::EBADF)?;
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
        me.add(pipe.writers(), 1);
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
    let quiet = me.quiet();
    let new = free_fifo(quiet).ok_or(Errno::ENFILE)?;
    let pipe = free_pipe(quiet, process).ok_or(Errno::ENFILE)?;
    pipes::start(&mut me.notes(), pipe, 0, 0);
    me.fill(new.field(Fifo::pipe), pipe.id());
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

/// The descriptor that `open` has given to a FIFO, if that is still what it stands for. Another thread can close it meanwhile.
#[inline(always)]
fn half_open(me: Caller, fd: i32) -> Option<FileId> {
    let file = me.descriptor(fd).map(Descriptor::file)?;
    if file.row().kind().is(FileKind::Fifo) {
        Some(file)
    } else {
        None
    }
}
/// The second step of an `open` that has said [`abi::HALF_OPEN`]. The program hears of the descriptor only after this.
#[unsafe(no_mangle)]
pub extern "C" fn finish_open(caller: u32, fd: i32) -> Reply {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let file = half_open(me, fd).ok_or(Errno::EBADF)?;
        meet(locked, me.slot, file).map(|()| 0)
    })
    .into()
}
/// The call ends without its result, so nobody hears of the descriptor. The thread has the open file then, as if it had kept it for
/// the time of the call, and `let_go` closes it.
#[unsafe(no_mangle)]
pub extern "C" fn give_up_open(caller: u32, fd: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let (Some(file), Some(fd)) = (half_open(me, fd), Fd::from_program(fd)) else {
            return Ok(());
        };
        let kept = me.thread.uses();
        if !kept.is(None) {
            return Err(Refusal::NotHere);
        }
        locked.set(me.place(fd), None);
        locked.set(kept, Some(file));
        Ok(())
    })
    .into()
}

// Using and closing

/// The pipe of an open FIFO.
#[inline(always)]
pub fn pipe_behind(row: &File) -> PipeId {
    pipe_of(row.fifo().get())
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
