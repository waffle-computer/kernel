//! Who is in a group, and what becomes of its things when somebody ends.
use super::rows::{give, parts, rows};
use super::{group_of, is_over, kind_in, member};
use crate::calls::begin;
use abi::layout::{Errno, GroupRowKind, MemoryState, Pinned};
use abi::{Answer, Refusal, Reply};
use ground::ids::{GroupRowId, MemoryId, Slot};
use ground::lock::{self, Locked, Quiet};
use ground::tables::global;
use ground::tables::memory_groups::{GroupRow, Loss, RunnerId, UsedFor};
use ground::tables::processes::Process;
use ground::word::Named;

// Beginning

/// The memory of the caller is for a group from now on, and the caller is its first member.
#[unsafe(no_mangle)]
pub extern "C" fn open_group(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        if GroupRowId::count() == 0 {
            return Err(Errno::ENOSYS.into());
        }
        let memory = me.process.memory().get().ok_or(Errno::EINVAL)?;
        if group_of(me.process).is_some() {
            return Err(Refusal::from(Errno::EINVAL));
        }
        locked.add(memory.group().row().members(), 1);
        Ok(())
    })
    .into()
}
/// The process in the row `child` becomes a member of the caller's group. Only tests call this, until `spawn` does it in the
/// change that makes the row.
#[unsafe(no_mangle)]
pub extern "C" fn join_group(caller: u32, child: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let (_, memory) = member(me)?;
        let members = memory.group().row().members();
        if members.get() >= global::most_members().get() {
            return Err(Refusal::from(Errno::EAGAIN));
        }
        locked.set(Slot::at(child).row().memory(), Some(memory));
        locked.add(members, 1);
        Ok(())
    })
    .into()
}
/// A number for a Worker that is to run a program.
#[unsafe(no_mangle)]
pub extern "C" fn new_runner(caller: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let next = RunnerId::after(global::runners().get());
        locked.set(global::runners(), Some(next));
        Ok::<_, Refusal>(next.number())
    })
    .into()
}

// Ending

/// The two who may still write for a process that is over.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Writer {
    /// The Worker that had it, which was told to stop: [`Process::held_by`].
    Worker,
    /// The one where its program ran: [`Process::runner`].
    Runner,
}
/// Whether somebody may write for the process, beside the one that is `proven` gone just now.
#[inline(always)]
fn has_writer(process: &Process, proven: Option<Writer>) -> bool {
    let by_worker = proven != Some(Writer::Worker) && !process.held_by().is(None);
    let by_runner = proven != Some(Writer::Runner) && !process.runner().is(None);
    by_worker || by_runner
}
/// The program of a process is over. If somebody may still write for it, this is called again when that one is `proven` gone.
///
/// It can be cut short after each savepoint. Whoever goes on calls it once more: each part leaves less to do, and with the last one
/// the process has nothing here any more.
pub fn leave(me: Locked, slot: Slot, proven: Option<Writer>) {
    let process = slot.row();
    let Some(memory) = group_of(process) else {
        return;
    };
    if !is_over(process) {
        lose(me, process, memory);
    }
    let gone = (!has_writer(process, proven)).then_some(slot);
    drop_uses(me, memory, slot);
    clean(me, memory, gone);
    if gone.is_some() {
        forget(me, slot, memory);
    }
}
/// Before anything is given up. Otherwise others could get what this one may still write to.
fn lose(me: Locked, process: &Process, memory: MemoryId) {
    let loss = match global::losses().get().next() {
        Some(loss) => loss,
        None => renumber(me),
    };
    me.set(global::losses(), loss);
    me.set(process.lost_at(), loss);
    me.add(memory.group().row().members(), -1);
    me.savepoint();
}
/// The count of losses begins again, and this is the next one. All that is there was there before every loss from now on, so
/// it keeps too much and never too little, wherever it is cut short.
#[cold]
fn renumber(me: Locked) -> Loss {
    for made in rows(me.quiet()).map(|row| row.row().made()) {
        if !made.is(Loss::NONE) {
            me.savepoint();
            me.set(made, Loss::NONE);
        }
    }
    // Also rows behind `proc_high` may wait for a Worker.
    for lost_at in Slot::first(Slot::count()).map(|slot| slot.row().lost_at()) {
        if !lost_at.is(Loss::NONE) {
            me.savepoint();
            me.set(lost_at, Loss::FIRST);
        }
    }
    Loss::SECOND
}
/// What the process holds goes. What it has published stays for the others, as long as there are any.
fn drop_uses(me: Locked, memory: MemoryId, slot: Slot) {
    let is_last = memory.group().row().members().is(0);
    for row in rows(me.quiet()) {
        let Some(kind) = kind_in(memory, row) else {
            continue;
        };
        let is_own = || row.row().owner().is(Some(slot));
        let (goes, loses_owner) = match kind {
            GroupRowKind::Hold => (is_own(), false),
            GroupRowKind::Publication => (is_last, is_own()),
            GroupRowKind::Pages
            | GroupRowKind::Area
            | GroupRowKind::Kept
            | GroupRowKind::Memory
            | GroupRowKind::Free
            | GroupRowKind::Retired => (false, false),
        };
        if goes {
            me.savepoint();
            drop_use(me, row);
        } else if loses_owner {
            me.savepoint();
            me.set(row.row().owner(), None);
        }
    }
}
/// A hold or a publication goes. Then its area may be one that nobody wants, see [`clean`].
pub fn drop_use(me: Locked, row: GroupRowId) {
    if let Some(area) = row.row().area().get() {
        me.add(area.row().uses(), -1);
    }
    give(me, row);
}
/// Looks at each part of a memory once. One that nobody wants goes, or stays without an owner while somebody may know it.
pub fn clean(me: Locked, memory: MemoryId, gone: Option<Slot>) {
    let lost = last_loss(me.quiet(), memory, gone);
    let mut before = memory.group();
    for part in parts(me.quiet(), memory) {
        if is_wanted(memory, part, gone) {
            before = part;
            continue;
        }
        if is_known(part.row(), lost) {
            keep(me, memory, part);
            before = part;
            continue;
        }
        me.savepoint();
        me.set(before.row().next(), part.row().next().get());
        give(me, part);
    }
}
/// The last loss among those that may still write to this memory.
#[inline(always)]
fn last_loss(_: Quiet, memory: MemoryId, gone: Option<Slot>) -> Loss {
    Slot::first(Slot::count())
        .filter(|&slot| Some(slot) != gone && slot.row().memory().is(Some(memory)))
        .map(|slot| slot.row().lost_at().get())
        .fold(Loss::NONE, Loss::max)
}
/// Whether somebody who was lost may know this part: when it was there at that time, or when it was ever pinned. Then programs may
/// have told each other about it, and one that is over still hears that.
#[inline(always)]
fn is_known(part: &GroupRow, lost: Loss) -> bool {
    lost != Loss::NONE && (part.made().get() < lost || !part.pins().is(Pinned::Never))
}
#[inline(always)]
fn is_wanted(memory: MemoryId, part: GroupRowId, gone: Option<Slot>) -> bool {
    let row = part.row();
    let Some(kind) = kind_in(memory, part) else {
        return false;
    };
    match kind {
        GroupRowKind::Pages => gone.is_none() || !row.owner().is(gone),
        GroupRowKind::Area => !row.uses().is(0) || is_pinned(memory, row),
        // The first part, which nobody gets.
        GroupRowKind::Memory => true,
        GroupRowKind::Kept
        | GroupRowKind::Hold
        | GroupRowKind::Publication
        | GroupRowKind::Free
        | GroupRowKind::Retired => false,
    }
}
/// Pins are for the living members.
#[inline(always)]
pub fn is_pinned(memory: MemoryId, area: &GroupRow) -> bool {
    area.pins().is(Pinned::Now) && !memory.group().row().members().is(0)
}
#[inline(always)]
fn keep(me: Locked, memory: MemoryId, part: GroupRowId) {
    let kept = UsedFor {
        kind: GroupRowKind::Kept,
        memory,
    };
    if !part.row().used_for().is(kept) {
        me.savepoint();
        me.set(part.row().used_for(), kept);
    }
}
/// Nobody can write for the process any more. The last one that had the memory leaves it to others.
fn forget(me: Locked, slot: Slot, memory: MemoryId) {
    let process = slot.row();
    me.set(process.memory(), None);
    me.set(process.lost_at(), Loss::NONE);
    if !Slot::first(Slot::count()).any(|other| other.row().memory().is(Some(memory))) {
        me.set(memory.row().state(), MemoryState::Free);
    }
}

/// The Worker with this number has provably stopped, or it never had the memory.
#[unsafe(no_mangle)]
pub extern "C" fn runner_gone(caller: u32, runner: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let runner = RunnerId::from_word(runner as i32);
        let is_its = |slot: &Slot| slot.row().runner().is(runner);
        let found = runner.and_then(|_| Slot::first(Slot::count()).find(is_its));
        if let Some(slot) = found {
            writer_gone(locked, slot, Writer::Runner);
            locked.set(slot.row().runner(), None);
        }
        Ok::<_, Refusal>(())
    })
    .into()
}
/// Whoever calls this forgets that writer in the same change. A process whose program goes on keeps what it has.
fn writer_gone(me: Locked, slot: Slot, writer: Writer) {
    if is_over(slot.row()) {
        leave(me, slot, Some(writer));
    }
}
/// The program of the process in the row `slot` is over. Only tests call this, until the end of a process does it.
#[unsafe(no_mangle)]
pub extern "C" fn leave_group(caller: u32, slot: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        leave(locked, Slot::at(slot), None);
        Ok::<_, Refusal>(())
    })
    .into()
}
/// The Worker that had this process has provably stopped. Only tests call this, until the burial of a Worker does it.
#[unsafe(no_mangle)]
pub extern "C" fn holder_gone(caller: u32, slot: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let slot = Slot::at(slot);
        writer_gone(locked, slot, Writer::Worker);
        locked.set(slot.row().held_by(), None);
        Ok::<_, Refusal>(())
    })
    .into()
}
