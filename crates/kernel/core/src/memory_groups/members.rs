//! Who is in a group, and what becomes of its things when somebody ends.
use super::rows::{give, parts, rows};
use super::{group_of, is_over, kind_in, member};
use crate::calls::{Caller, begin};
use crate::ends::{finish_or_go_on, go_on_after_cut};
use crate::futexes::stop_waiting;
use crate::mappings::{gate, turns};
use crate::signals::kill;
use crate::workers::demand_if_queued;
use abi::layout::{Errno, GroupRowKind, Job, MemoryState, Pinned};
use abi::times::Moment;
use abi::{Answer, Refusal, Reply};
use ground::ids::{GroupRowId, MemoryId, Slot};
use ground::lock::{self, Locked, Quiet};
use ground::tables::global;
use ground::tables::memory_groups::{GroupRow, Loss, RunnerId, UsedFor};
use ground::tables::processes::{Process, Signal};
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
        if group_of(me.process).is_some() || me.has_threads() || is_borrowed(me.process) {
            return Err(Refusal::from(Errno::EINVAL));
        }
        // It may have lost a thread, which is counted in this memory until the process has ended.
        if !me.thread.kill().is(None) {
            return Err(Errno::EAGAIN.into());
        }
        locked.add(memory.group().row().members(), 1);
        Ok(())
    })
    .into()
}
/// Whether the memory is that of a waiting parent, which a group would take with it. The parent has none itself until it gets this
/// one back or goes on in another, and one that has been killed waits as well. A child that has begun a program has given it back.
/// The page has no memory and lends none.
///
/// A copy looks the same when the parent has no memory for another reason. So such a child begins a program first.
fn is_borrowed(process: &Process) -> bool {
    let may_lend = |parent: Slot| parent.row().memory().is(None) && !parent.row().is_page().get();
    process.executed().is(0) && process.parent().get().is_some_and(may_lend)
}
/// A new process becomes a member of the group of its parent, in the change that makes it. So the group stays also when the parent
/// ends first.
#[inline(always)]
pub fn join_group(me: Locked, parent: Caller, child: Slot) -> Result<(), Errno> {
    let (_, memory) = member(parent).or(Err(Errno::EINVAL))?;
    let members = memory.group().row().members();
    if members.get() >= global::most_members().get() {
        return Err(Errno::EAGAIN);
    }
    me.set(child.row().memory(), Some(memory));
    me.add(members, 1);
    Ok(())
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
pub fn has_writer(process: &Process, proven: Option<Writer>) -> bool {
    let by_worker = proven != Some(Writer::Worker) && !process.held_by().is(None);
    let by_runner = proven != Some(Writer::Runner) && !process.runner().is(None);
    by_worker || by_runner
}
/// The program of a process is over, or needs a memory of its own.
///
/// It can be cut short after each savepoint. Whoever goes on calls it once more: each part leaves less to do, and with the last one
/// the process has nothing here any more. If somebody may still write for it, that is so only after [`writer_gone`].
pub fn leave_group(me: Locked, slot: Slot) {
    leave(me, slot, None);
}
fn leave(me: Locked, slot: Slot, proven: Option<Writer>) {
    let process = slot.row();
    let Some(memory) = group_of(process) else {
        return;
    };
    if !is_over(process) {
        // While it still counts as a member, because its wait is counted there too.
        stop_waiting(me, process);
        lose(me, process, memory);
    }
    let gone = (!has_writer(process, proven)).then_some(slot);
    drop_uses(me, memory, slot);
    clean(me, memory, gone);
    if gone.is_some() {
        turns::take_back(me, process);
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
        crate::mappings::lifecycle::detach_memory(me, memory);
        me.set(memory.row().state(), MemoryState::Free);
    }
}

/// The Worker with this number has provably stopped, or it never had the memory. If its program was not over, the process ends as
/// one whose Worker is lost. If the next one waited for this, it begins.
///
/// It says nothing of a copy that is half done, because no runner makes one. `Busy` names a Worker, and both numbers begin at 1.
#[unsafe(no_mangle)]
pub extern "C" fn runner_gone(caller: u32, runner: u32, now: Moment) -> Answer {
    let (me, mut outside) = begin(caller);
    let answer = lock::with(&mut outside, me.worker, |locked| {
        // It may have been this runner's process, which says nothing of it any more once its next program begins.
        go_on_after_cut(locked, now);
        let Some(slot) = whose(locked.quiet(), RunnerId::from_word(runner as i32)) else {
            return Ok::<_, Refusal>(());
        };
        let row = slot.row();
        let was_over = is_over(row);
        let is_replaced = !row.after().is(Job::None);
        // Before this one may forget which memory it was.
        if let Some(memory) = row.memory().get() {
            gate::wake_members(locked, memory);
        }
        writer_gone(locked, slot, Writer::Runner);
        locked.set(row.runner(), None);
        if is_replaced {
            finish_or_go_on(locked, slot, now);
        } else if !was_over {
            // Nobody spares process number 1 this, as when its Worker is lost.
            kill(locked, slot, Signal::KILL);
            locked.wake(slot);
        }
        Ok(())
    });
    demand_if_queued();
    answer.into()
}
/// Also a row behind `proc_high` may wait for its runner.
#[inline(always)]
fn whose(_: Quiet, runner: Option<RunnerId>) -> Option<Slot> {
    runner?;
    Slot::first(Slot::count()).find(|slot| slot.row().runner().is(runner))
}
/// Whoever calls this forgets that writer in the same change. A process whose program goes on keeps what it has.
pub fn writer_gone(me: Locked, slot: Slot, writer: Writer) {
    if is_over(slot.row()) {
        leave(me, slot, Some(writer));
    }
}
