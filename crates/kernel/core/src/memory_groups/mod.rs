//! Memory groups: several processes in one memory. Each has parts of it for itself, and they share others, which are called areas.
//! `docs/host-abi.md` says what programs ask for, and `packages/waffle/kernel/core/memory-groups.ts` what is in the table.
//!
//! A member is over when the kernel ends it, and gone when nobody can write for it any more. What it had for itself goes when it
//! is gone, and everything else when it is over.
mod areas;
mod members;
mod places;
mod rows;

pub use members::{Writer, has_writer, join_group, leave_group, writer_gone};

use crate::calls::Caller;
use abi::layout::{Errno, GroupRowKind};
use ground::ids::{GroupRowId, MemoryId, Slot};
use ground::tables::memory_groups::{Loss, UsedFor};
use ground::tables::processes::Process;

/// The kind of a row, when it belongs to this memory.
#[inline(always)]
fn kind_in(memory: MemoryId, row: GroupRowId) -> Option<GroupRowKind> {
    let UsedFor { kind, memory: of } = row.row().used_for().get()?;
    if of == memory { Some(kind) } else { None }
}
/// The memory that a process shares with others, also when it is over and somebody may still write for it. A program with
/// threads has a memory too, and no group.
pub fn group_of(process: &Process) -> Option<MemoryId> {
    if GroupRowId::count() == 0 {
        return None;
    }
    let memory = process.memory().get()?;
    let is_living = !memory.group().row().members().is(0);
    if is_living || is_over(process) {
        Some(memory)
    } else {
        None
    }
}
#[inline(always)]
fn is_over(process: &Process) -> bool {
    !process.lost_at().is(Loss::NONE)
}
/// The caller's process and its memory. `ESRCH` when it is in no group.
#[inline(always)]
fn member(me: Caller) -> Result<(Slot, MemoryId), Errno> {
    let memory = group_of(me.process).filter(|_| !is_over(me.process));
    Ok((me.thread.home().get(), memory.ok_or(Errno::ESRCH)?))
}
