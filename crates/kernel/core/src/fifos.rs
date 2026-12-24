//! FIFOs. The name is a file of the store, and the bytes are in a pipe, which is there as long as somebody has the FIFO open.
//!
//! Opening one may have to wait, so it takes two steps. [`Attaching`] is part of the change that opens the file: the descriptor, the
//! handle and the count of readers or writers come to be together. [`meet`] lets those go on who waited for this end, and waits
//! until somebody has opened the other one. Whoever opens a file for a program needs both.
use crate::calls::{Caller, begin};
use crate::pipes::{self, End, close_end, free_pipe};
use crate::waits::{wait_on, wake_waiters};
use abi::layout::{Errno, FileKind};
use abi::{Answer, Refusal, Reply, Stop};
use ground::free::Fresh;
use ground::ids::{Fd, FifoId, FileId, HandleId, InodeId, PipeId, Slot};
use ground::lock::{self, Locked, Quiet};
use ground::tables::fifos::Fifo;
use ground::tables::files::{Descriptor, File, FileFlags};
use ground::undo::Notes;

// Opening

/// What the first step of an `open` takes.
#[derive(Clone, Copy)]
pub struct Attaching {
    place: Place,
    flags: FileFlags,
    /// What the new file says in `File::others`.
    others: u32,
}
/// Where the FIFO is.
#[derive(Clone, Copy)]
enum Place {
    /// Somebody has it open.
    There(FifoId),
    New {
        inode: InodeId,
        fifo: Fresh<FifoId>,
        pipe: Fresh<PipeId>,
    },
}
impl Attaching {
    /// `flags` are those of the new file, which is on the FIFO `inode`.
    #[inline(always)]
    pub fn plan(
        quiet: Quiet,
        me: Caller,
        inode: InodeId,
        flags: FileFlags,
    ) -> Result<Attaching, Errno> {
        let (reads, writes) = (flags.may_read(), flags.may_write());
        if !reads && !writes {
            return Err(Errno::EINVAL);
        }
        let there = find(quiet, inode);
        let nobody_reads = there.is_none_or(|fifo| pipe_of(fifo).row().readers().is(0));
        if writes && !reads && flags.is_nonblocking() && nobody_reads {
            return Err(Errno::ENXIO);
        }
        let place = match there {
            Some(fifo) => Place::There(fifo),
            None => Place::New {
                inode,
                fifo: free_fifo(quiet).ok_or(Errno::ENFILE)?,
                pipe: free_pipe(quiet, me).ok_or(Errno::ENFILE)?,
            },
        };
        let row = place.fifo().row();
        // Whoever opens both ends has met somebody: itself.
        let others = if reads && writes {
            row.reader_opens().get().wrapping_sub(1)
        } else {
            let opens = if reads {
                row.writer_opens()
            } else {
                row.reader_opens()
            };
            let has_met = there.is_some_and(|fifo| {
                let pipe = pipe_of(fifo).row();
                let ends = if reads {
                    pipe.writers()
                } else {
                    pipe.readers()
                };
                !ends.is(0)
            });
            opens.get().wrapping_sub(has_met as u32)
        };
        Ok(Attaching {
            place,
            flags,
            others,
        })
    }
    /// `handle` is the one that the change has made for `file`. This writes down the rest of the row, whose kind has to be
    /// `FileKind::Fifo`.
    #[inline(always)]
    pub fn make(self, notes: &mut Notes, file: Fresh<FileId>, handle: HandleId) {
        let id = self.place.fifo();
        let fifo = id.row();
        if let Place::New { inode, fifo, pipe } = self.place {
            pipes::start(notes, pipe, 0, 0);
            let name = notes.note(fifo.id().row().inode());
            let marked = notes.mark();
            marked.put(name, Some(inode));
            marked.fill(fifo.field(Fifo::pipe), pipe.id());
        }
        let pipe = pipe_of(id).row();
        let readers = notes.note(pipe.readers());
        let writers = notes.note(pipe.writers());
        let reader_opens = notes.note(fifo.reader_opens());
        let writer_opens = notes.note(fifo.writer_opens());
        let marked = notes.mark();
        if self.flags.may_read() {
            marked.put(readers, readers.get() + 1);
            marked.put(reader_opens, reader_opens.get().wrapping_add(1));
        }
        if self.flags.may_write() {
            marked.put(writers, writers.get() + 1);
            marked.put(writer_opens, writer_opens.get().wrapping_add(1));
        }
        marked.fill(file.field(File::fifo), id);
        marked.fill(file.field(File::name), Some(handle));
        marked.fill(file.field(File::others), self.others);
    }
}
impl Place {
    #[inline(always)]
    fn fifo(self) -> FifoId {
        match self {
            Place::There(fifo) => fifo,
            Place::New { fifo, .. } => fifo.id(),
        }
    }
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
