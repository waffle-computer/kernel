//! A claim keeps each address and its write entitlement stable across a
//! suspension. The worker fills copies under Busy. Only finish can discard
//! the old allocation of a remap.
use super::{
    CREATING, Maps, NEW_TWIN, TRANSIENT, UPGRADING, change_flags, drop_map, lifetime, part_of,
    reference, turns,
};
use crate::calls::{Caller, begin};
use abi::layout::Errno;
use abi::mappings::{Fill, Finish, Operation, PartState, flags, protection::PROT_WRITE};
use abi::{Answer, Numbered, Refusal};
use core::num::NonZeroU32;
use ground::free::Table;
use ground::ids::{MemoryId, MemoryMapId};
use ground::lock::{self, Locked};
use ground::word::Named;

#[inline(never)]
pub(super) fn claim(
    locked: Locked,
    first: MemoryMapId,
    writable: Option<NonZeroU32>,
    duplicate: bool,
) -> Result<(), Errno> {
    for id in Maps::allocation(first) {
        let row = id.row();
        let mut bits = row.flags().load();
        if bits & (flags::FILLED | flags::CHANGING) != flags::FILLED {
            return Err(Errno::EAGAIN);
        }
        if duplicate {
            locked.set(
                row.count(),
                row.count().get().checked_add(1).ok_or(Errno::EOVERFLOW)?,
            );
        }
        if let Some(twin) = writable.filter(|_| bits & flags::WRITABLE == 0) {
            bits |= UPGRADING;
            bits |= supply_twin(locked, first, id, twin);
        }
        change_flags(locked, id, bits | flags::CHANGING);
    }
    Ok(())
}

#[inline(always)]
fn supply_twin(locked: Locked, first: MemoryMapId, id: MemoryMapId, twin: NonZeroU32) -> u32 {
    let row = id.row();
    if !row.twin().is(0) {
        return 0;
    }
    let offset = row.address().get() - first.row().address().get();
    locked.set(row.twin(), twin.get() + offset);
    NEW_TWIN
}

const _: Fill = mapping_fill;

#[unsafe(no_mangle)]
pub extern "C" fn mapping_fill(caller: u32, map: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let id = reference(map)?;
        let row = id.row();
        let memory = me.process.memory().get().ok_or(Errno::ENOTSUP)?;
        if !row.memory().is(Some(memory)) {
            return Err(Refusal::from(Errno::EINVAL));
        }
        let part = row.part().get().ok_or(Errno::EINVAL)?;
        if !turns::holds(locked.quiet(), me.worker, part) {
            return Err(Errno::EBUSY.into());
        }
        turns::intact(locked.quiet(), memory)?;
        let part = part.part();
        if !part.state().is(PartState::Full) {
            return Err(Errno::EAGAIN.into());
        }
        let mut bits = row.flags().load();
        let writing = bits & UPGRADING != 0 || bits & CREATING != 0 && !row.twin().is(0);
        if bits & flags::FILLED != 0 && (!writing || bits & flags::WRITABLE != 0) {
            return Ok(());
        }
        if writing {
            bits |= flags::WRITABLE;
        }
        // Busy orders publication. Journal both cursors in case a worker
        // stops while upgrading an already visible read-only copy.
        let mut notes = locked.notes();
        notes.note(row.seen());
        notes.note(row.brought());
        notes.mark();
        row.seen()
            .without_lock()
            .store_long(part.brings().load_long());
        row.brought()
            .without_lock()
            .store(memory.row().turn().load().wrapping_sub(1));
        change_flags(locked, id, bits | flags::FILLED);
        Ok(())
    })
    .into()
}

#[inline(always)]
fn owned(memory: MemoryId, value: u32) -> Result<MemoryMapId, Errno> {
    let id = reference(value)?;
    let row = id.row();
    if row.part().is(None)
        || !row.memory().is(Some(memory))
        || row.flags().load() & flags::CHANGING == 0
    {
        return Err(Errno::EINVAL);
    }
    Ok(id)
}

#[inline(never)]
fn settle(
    locked: Locked,
    first: MemoryMapId,
    op: Operation,
    write: bool,
    commit: bool,
) -> Result<(), Refusal> {
    for id in Maps::allocation(first) {
        let row = id.row();
        let bits = row.flags().load();
        if commit && (bits & flags::FILLED == 0 || write && bits & flags::WRITABLE == 0) {
            return Err(Errno::EIO.into());
        }
        if !commit && bits & CREATING != 0 {
            drop_map(locked, id);
            continue;
        }
        let mut keep = bits & !TRANSIENT;
        if !commit && matches!(op, Operation::Map | Operation::Remap) {
            locked.add(row.count(), -1);
        }
        if !commit && bits & NEW_TWIN != 0 {
            locked.set(row.twin(), 0);
        }
        if !commit && bits & UPGRADING != 0 || commit && op == Operation::Protect && !write {
            keep &= !flags::WRITABLE;
        }
        change_flags(locked, id, keep);
    }
    Ok(())
}

/// A sibling may have reentered an exchange after our last one. Anyone
/// taking Busy after this check must revalidate the copy under this lock.
#[inline(never)]
fn available(caller: u32, first: MemoryMapId) -> Result<(), Refusal> {
    for id in Maps::allocation(first) {
        let part = part_of(id);
        if part.part().busy().load() != turns::UNHELD {
            Caller::of(caller)
                .area()
                .stage()
                .put_long(abi::mappings::result::BYTES, part.word() as u64);
            return Err(Errno::EAGAIN.into());
        }
    }
    Ok(())
}

const _: Finish = mapping_finish;

#[unsafe(no_mangle)]
pub extern "C" fn mapping_finish(
    caller: u32,
    first: u32,
    previous: u32,
    op: i32,
    prot: u32,
    commit: bool,
) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let op = Operation::from_number(op).ok_or(Errno::EINVAL)?;
        let memory = me.process.memory().get().ok_or(Errno::ENOTSUP)?;
        let target = owned(memory, first)?;
        available(caller, target)?;
        if op == Operation::Remap {
            available(caller, owned(memory, previous)?)?;
        }
        if commit {
            turns::intact(locked.quiet(), memory)?;
        }
        if op == Operation::Unmap && commit {
            return Ok(lifetime::release(locked, target));
        }
        settle(locked, target, op, prot & PROT_WRITE != 0, commit)?;
        if op != Operation::Remap {
            return Ok(false);
        }
        let old = owned(memory, previous)?;
        if commit {
            return Ok(lifetime::release(locked, old));
        }
        settle(locked, old, Operation::Unmap, false, false)?;
        Ok(false)
    })
    .into()
}
