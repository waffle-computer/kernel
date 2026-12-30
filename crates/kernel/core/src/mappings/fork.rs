//! One list belongs to the memory in use, however many parents wait for it.
//! The mover needs its own references before the holder can change that list.
use super::{Maps, change_flags, part_of, turns};
use crate::calls::{Caller, begin};
use crate::signals;
use abi::layout::{Errno, ProcessState};
use abi::mappings::MappingSplit;
use abi::mappings::flags::{CHANGING, FILLED, LAST, MAY_WRITE, WRITABLE};
use abi::{Answer, Refusal};
use ground::free::{Fresh, Table};
use ground::ids::{MemoryId, MemoryMapId, Slot};
use ground::lock::{self, Locked, Quiet};
use ground::tables::mappings::MemoryMap;
use ground::tables::processes::{Lives, Process, Signal};

/// A fork beside other threads always copies, while they are still held.
/// A lone caller can lend the original even when there is no room for another list.
pub(crate) fn inherit(locked: Locked, me: Caller, child: Slot) -> Result<(), Refusal> {
    let Some(memory) = me.process.memory().get() else {
        return Ok(());
    };
    if me.has_threads() {
        return separate(locked, memory, child, false);
    }
    settled(locked.quiet(), memory)?;
    Ok(())
}

const _: MappingSplit = mapping_split;

/// The Worker has chosen to send the child away or to give a waiting
/// parent its own instance. Neither may run until its new copies are filled.
#[unsafe(no_mangle)]
pub extern "C" fn mapping_split(caller: u32, to: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let mover = Slot::at(to);
        let row = mover.row();
        if to >= Slot::count() || !row.home().is(mover) || !row.state().is(ProcessState::Running) {
            return Err(Errno::ESRCH.into());
        }
        if !row.worker().is(Lives::from(me.worker)) || !row.memory().is(None) {
            return Err(Errno::EINVAL.into());
        }
        let Some(memory) = me.process.memory().get() else {
            return Ok(());
        };
        let deferred = !row.parent().is(Some(me.thread.home().get()));
        separate(locked, memory, mover, deferred)
    })
    .into()
}

#[inline(always)]
fn settled(quiet: Quiet, memory: MemoryId) -> Result<usize, Refusal> {
    turns::intact(quiet, memory)?;
    let mut count = 0;
    for id in Maps::all(memory) {
        let flags = id.row().flags().load();
        if flags & CHANGING != 0 || flags & FILLED == 0 {
            return Err(Errno::EAGAIN.into());
        }
        count += 1;
    }
    Ok(count)
}

fn separate(locked: Locked, memory: MemoryId, mover: Slot, deferred: bool) -> Result<(), Refusal> {
    let count = settled(locked.quiet(), memory)?;
    if count == 0 {
        return Ok(());
    }
    let free =
        || MemoryMapId::first(MemoryMapId::MOST).filter_map(|id| Fresh::of(locked.quiet(), id));
    // An immediate fork can still roll back. A waiting parent already got
    // its child's pid. Commit its fatal signal alone, before adding any rows.
    if deferred && free().take(count).count() != count {
        signals::send(locked, mover, Signal::KILL);
        locked.savepoint();
        return Err(Errno::EAGAIN.into());
    }
    let mut available = free();
    let mut tail: Option<Fresh<MemoryMapId>> = None;
    // A detached copy carries the source turn in its initial Brought.
    // The first fill under Busy replaces it with the then-current cursor.
    let brought = memory.row().turn().load().wrapping_sub(1);
    for source in Maps::all(memory) {
        let new = available.next().ok_or(Errno::EAGAIN)?;
        copy(locked, source, new, brought);
        if let Some(previous) = tail {
            locked.fill(previous.field(MemoryMap::next_of_memory), Some(new.id()));
        } else {
            locked.set(mover.row().pending_maps(), Some(new.id()));
        }
        tail = Some(new);
    }
    Ok(())
}

/// Only the new part link and writer count are visible to other memories.
/// The copy has no resident memory, file cursor or bytes of its own yet.
fn copy(locked: Locked, source: MemoryMapId, new: Fresh<MemoryMapId>, brought: u32) {
    let part = part_of(source);
    let head = part.part().maps();
    let old = source.row();
    let flags = old.flags().load() & (WRITABLE | MAY_WRITE | LAST);
    locked.fill(new.field(MemoryMap::memory), None);
    locked.fill_from(new.field(MemoryMap::address), old.address());
    locked.fill_from(new.field(MemoryMap::twin), old.twin());
    locked.fill_from(new.field(MemoryMap::count), old.count());
    locked.fill_from(new.field(MemoryMap::next_of_part), head);
    locked.fill(new.field(MemoryMap::next_of_memory), None);
    locked.fill(new.field(MemoryMap::seen), 0);
    locked.fill(new.field(MemoryMap::brought), brought);
    change_flags(locked, new.id(), flags);
    let row = new.id().row();
    locked.set(row.part(), Some(part));
    locked.set(head, Some(new.id()));
    if flags & (WRITABLE | MAY_WRITE) != 0 {
        let Some(file) = part.part().of_file().get() else {
            ground::trap();
        };
        locked.add(file.row().writers(), 1);
    }
}

/// A reservation can change memory rows while it waits. Bind the copies
/// only when the Worker actually takes the memory, in the same transaction.
pub(crate) fn install(locked: Locked, process: &Process, memory: MemoryId) {
    let Some(first) = process.pending_maps().get() else {
        return;
    };
    let row = memory.row();
    let turn = first.row().brought().load().wrapping_add(1);
    locked.set(row.turn(), turn);
    locked.confirm(row.turn());
    locked.set(row.maps(), Some(first));
    for id in Maps::all(memory) {
        locked.set(id.row().memory(), Some(memory));
    }
}
