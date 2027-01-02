//! Long writes into a pipe or a connection that has nothing in it. One step has three parts, as for a file in `long_writes.rs`:
//!
//! 1. [`take_block`] lends a block to this Worker, which nobody else looks at.
//! 2. JavaScript copies the program's bytes into it. Nobody has the lock then.
//! 3. [`finish_write`] gives the block to the pipe in place of its own, in one change with the count that says so.
//!
//! The block belongs to the Worker and not to the program: another thread may end the program in the middle of the copy, and then the
//! block has to stay where it is until the Worker is through with it. One that is lost has its blocks taken away in `bury`.
//!
//! So nobody else frees it or gets it meanwhile, and its number means the same block at both ends of the step, however long the copy
//! takes. What the pipe was in between makes no difference: when it has nothing in it at the end, it can have these bytes.
use crate::calls::{Caller, begin};
use crate::held::{Step, keep, opened};
use crate::pipes::{PIPE_BUF, ask_for_room, end_to_write, free_block, held, new_block, start_over};
use crate::sockets::{wait_for_room, way_out};
use crate::waits::{wait_if_it_may, wake_for};
use abi::layout::{FileKind, shown};
use abi::questions::Ready;
use abi::{Answer, Refusal, Reply, Stop};
use ground::ids::{BlockId, FileId, Owner, PipeId};
use ground::lock::{self, Locked, Outside, Quiet};
use ground::tables::files::BlockOwner;

/// Lends a block for the next step of a write of `bytes`, and answers how many of them it is for. The stage has its number and where
/// it is. 0 when the step has to go over the stage: there are bytes in the pipe already, no block is to be had, or the write comes to
/// an error. When there is no room at all it waits, so that the pipe is empty again if somebody takes everything at once.
///
/// `send` is only `for_sockets`. Another thread may have put a pipe at the descriptor since the caller looked.
#[unsafe(no_mangle)]
pub extern "C" fn take_block(
    caller: u32,
    fd: i32,
    bytes: u32,
    how: u32,
    for_sockets: bool,
) -> Reply {
    let (me, mut outside) = begin(caller);
    // The page writes without the module beside a program.
    if me.worker == Owner::PAGE {
        return Ok::<u32, Stop>(0).into();
    }
    let step = Step(how);
    lock::with_hot(&mut outside, me.worker, |locked| {
        let file = opened(me, fd, step)?;
        if for_sockets && !file.row().kind().is(FileKind::Socket) {
            return Ok(0);
        }
        let Some(pipe) = pipe_to_write(locked.quiet(), file) else {
            return Ok(0);
        };
        let row = pipe.row();
        let there = held(row);
        if there == 0 {
            return Ok(lend(locked, me, file, step, bytes));
        }
        if there < row.bytes().get() || row.block().is(None) {
            return Ok(0);
        }
        Err(wait(locked, me, file, step, pipe))
    })
    .into()
}
#[inline(always)]
fn lend(locked: Locked, me: Caller, file: FileId, step: Step, bytes: u32) -> u32 {
    let Some(block) = new_block(locked, borrower(me)) else {
        return 0;
    };
    let stage = me.area().stage();
    stage.put_word(shown::TAIL, block.index());
    stage.put_word(shown::FIRST, block.bytes().place());
    keep(locked, me, file, step);
    // A full block may be the first part of a send. If publication loses the race, the
    // next first step chooses its own limit. A resumed transfer never replaces it.
    if bytes > BlockId::BYTES && !step.is_later() && file.row().kind().is(FileKind::Socket) {
        let socket = file.row().socket().get().row();
        locked.set(me.thread.socket_limit(), socket.send_limit().get());
    }
    bytes.min(BlockId::BYTES)
}
#[inline(always)]
fn borrower(me: Caller) -> BlockOwner {
    BlockOwner::from(me.worker.as_worker())
}
/// The pipe that takes the bytes of a write to this file, if nothing is in the way of that.
#[inline(always)]
fn pipe_to_write(quiet: Quiet, file: FileId) -> Option<PipeId> {
    let row = file.row();
    let pipe = if row.kind().is(FileKind::Socket) {
        way_out(row.socket().get().row())
    } else {
        end_to_write(quiet, row).ok()
    };
    pipe.filter(|pipe| !pipe.row().readers().is(0))
}
#[inline(always)]
fn wait(locked: Locked, me: Caller, file: FileId, step: Step, pipe: PipeId) -> Stop {
    let row = file.row();
    if row.kind().is(FileKind::Socket) {
        return wait_for_room(locked, me, file, step, pipe, PIPE_BUF);
    }
    match wait_if_it_may(locked, me, file, pipe.row().write_wait()) {
        Ok(seen) => {
            ask_for_room(locked, pipe.row(), PIPE_BUF);
            Stop::NotYet(seen)
        }
        Err(errno) => errno.into(),
    }
}

/// The first `bytes` of the lent block are in it now, and it goes to the pipe. Answers 0 when it did not, because somebody else has
/// written meanwhile or nobody reads any more. The block is free again then.
#[unsafe(no_mangle)]
pub extern "C" fn finish_write(caller: u32, fd: i32, block: u32, bytes: u32, how: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    finish(&mut outside, me, fd, BlockId::at(block), bytes, Step(how)).into()
}
#[inline(always)]
fn finish(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    block: BlockId,
    bytes: u32,
    step: Step,
) -> Result<bool, Refusal> {
    if me.worker == Owner::PAGE {
        return Err(Refusal::NotHere);
    }
    lock::with_hot(outside, me.worker, |locked| {
        if block.index() >= BlockId::count() || !block.owner().is(Some(borrower(me))) {
            return Err(Refusal::NotHere);
        }
        let to = opened(me, fd, step)
            .ok()
            .and_then(|file| pipe_to_write(locked.quiet(), file));
        let empty = to.filter(|pipe| bytes > 0 && held(pipe.row()) == 0);
        let Some(pipe) = empty else {
            free_block(locked, block);
            return Ok(false);
        };
        give(locked, pipe, block, bytes.min(BlockId::BYTES));
        Ok(true)
    })
}

/// The pipe has nothing in it, and gets this block in place of its own, with `count` bytes.
#[inline(always)]
fn give(me: Locked, pipe: PipeId, block: BlockId, count: u32) {
    let row = pipe.row();
    if let Some(old) = row.block().get() {
        free_block(me, old);
    } else {
        me.set(row.bytes(), BlockId::BYTES);
    }
    me.set(block.owner(), Some(pipe.into()));
    me.set(row.block(), Some(block));
    start_over(me, row);
    me.add_hot(row.head(), count as i32);
    wake_for(me, row.read_wait(), Ready::READ);
}

/// An exception, such as a full stack, has ended a write of this Worker in the middle. The program ends, and then nobody copies into its
/// block any more.
pub fn give_block_back(outside: &mut Outside, me: Caller) -> Result<(), Refusal> {
    if me.worker == Owner::PAGE {
        return Ok(());
    }
    let owner = Some(borrower(me));
    // Nobody else changes that, so it needs no lock.
    let is_left = |block: &BlockId| block.owner().is(owner);
    let Some(block) = BlockId::first(BlockId::count()).find(is_left) else {
        return Ok(());
    };
    lock::with(outside, me.worker, |locked| {
        free_block(locked, block);
        Ok(())
    })
}
