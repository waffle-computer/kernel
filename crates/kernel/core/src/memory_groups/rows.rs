//! Rows of the table: who gets one, and which there are.
use super::kind_in;
use abi::layout::{GroupRowKind, group};
use ground::free::Fresh;
use ground::ids::{GroupRowId, MemoryId};
use ground::lock::{Locked, Quiet};
use ground::tables::global;
use ground::tables::memory_groups::{GroupRow, UsedFor};

/// All rows that were ever used, without those that stand for the memories.
#[inline(always)]
pub fn rows(_: Quiet) -> impl Iterator<Item = GroupRowId> {
    let high = global::group_row_high().get().min(GroupRowId::count());
    (MemoryId::MOST..high).map(GroupRowId::at)
}
/// The parts of a memory, from the lowest place on. The first is the one that nobody gets.
#[inline(always)]
pub fn parts(_: Quiet, memory: MemoryId) -> impl Iterator<Item = GroupRowId> {
    let mut next = Some(memory.group());
    // It ends by itself. The count is for a list that is broken, which must not keep the lock.
    (0..GroupRowId::count()).map_while(move |_| {
        let part = next?;
        next = part.row().next().get();
        Some(part)
    })
}

/// A free row, for this memory from now on. What is in it is still to be filled in. Nothing when all are in use, or when this group
/// has as many as one may have.
pub fn take(me: Locked, kind: GroupRowKind, memory: MemoryId) -> Option<Fresh<GroupRowId>> {
    let count = GroupRowId::count();
    let own = memory.group().row();
    if own.rows().get() >= count / 2 {
        return None;
    }
    let (first, hint) = (MemoryId::MOST, global::group_row_hint());
    // It can say anything, also what is behind the table.
    let from = hint.get().max(first).min(count);
    let new = (from..count)
        .chain(first..from)
        .find_map(|index| Fresh::of(me.quiet(), GroupRowId::at(index)))?;
    let id = new.id();
    let after = id.index() + 1;
    me.fill(hint, after);
    if after > global::group_row_high().get() {
        me.set(global::group_row_high(), after);
    }
    me.fill(new.field(GroupRow::made), global::losses().get());
    me.set(id.row().used_for(), UsedFor { kind, memory });
    me.add(own.rows(), 1);
    Some(new)
}
/// Nobody has it any more. No handle that names it now will ever mean what comes into it next.
pub fn give(me: Locked, id: GroupRowId) {
    const MOST: u32 = group::MOST_TIMES as u32;
    let row = id.row();
    if let Some(UsedFor { memory, .. }) = row.used_for().get() {
        me.add(memory.group().row().rows(), -1);
    }
    if row.times().get() >= MOST {
        return me.set(row.used_for(), UsedFor::RETIRED);
    }
    me.add(row.times(), 1);
    me.set(row.used_for(), UsedFor::NOTHING);
    let hint = global::group_row_hint();
    if id.index() < hint.get() {
        me.fill(hint, id.index());
    }
}
/// The rows of this kind in a memory.
#[inline(always)]
pub fn of_kind(
    quiet: Quiet,
    kind: GroupRowKind,
    memory: MemoryId,
) -> impl Iterator<Item = GroupRowId> {
    rows(quiet).filter(move |&row| kind_in(memory, row) == Some(kind))
}
