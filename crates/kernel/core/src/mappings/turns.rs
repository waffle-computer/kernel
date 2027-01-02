//! A turn counts threads that can still store a note of that age. The Worker
//! takes the returned turn and checks the published copies before any store.
use super::{Maps, part_of, recovery};
use crate::calls::{Caller, begin};
use crate::memories::memory_of;
use crate::memory_groups::group_of;
use abi::layout::{Errno, MemoryObjectKind};
use abi::mappings::{self, Busy, InTurn, PIECE, PartState, Turn, flags};
use abi::{Answer, Numbered, Refusal};
use ground::free::Table;
use ground::ids::{MemoryId, MemoryMapId, MemoryObjectId, Owner};
use ground::lock::{self, Locked, Quiet};
use ground::tables::processes::Process;
use ground::word::{Named, Word};

const _: mappings::MappingTurn = mapping_turn;
const _: mappings::Find = mapping_find;
const _: mappings::Next = mapping_next;
const _: mappings::MappingCopy = mapping_copy;
const _: mappings::MappingBusy = mapping_busy;
const _: mappings::Exchange = mapping_exchange;

/// Each answer on the stage has 64 bits.
const SLOT: u32 = size_of::<u64>() as u32;

pub(crate) fn intact(_: Quiet, memory: MemoryId) -> Result<(), Refusal> {
    if memory.row().torn().load() {
        return Err(Errno::EINTR.into());
    }
    Ok(())
}

#[inline(always)]
fn current(quiet: Quiet, me: Caller) -> Result<MemoryId, Refusal> {
    let memory = me.process.memory().get().ok_or(Errno::ENOTSUP)?;
    intact(quiet, memory)?;
    Ok(memory)
}

fn inside(memory: MemoryId, turn: u32) -> &'static Word<u32> {
    if turn.is_multiple_of(2) {
        return memory.row().in_turn();
    }
    memory.row().in_next()
}

/// What the thread says of itself while it is counted there.
fn side(turn: u32) -> InTurn {
    if turn.is_multiple_of(2) {
        InTurn::Even
    } else {
        InTurn::Odd
    }
}

/// Changes of program and retirement are serialized by the lock, and so is
/// every change of a turn. The counts also order stores against a Worker that
/// looks for company under Busy.
#[inline(always)]
fn enter(locked: Locked, thread: &Process, memory: MemoryId) -> u32 {
    let now = memory.row().turn().load();
    let count = inside(memory, now);
    let mut notes = locked.notes();
    notes.note(count);
    let own = notes.note(thread.in_turn());
    let marked = notes.mark();
    count.without_lock().count(1);
    marked.put(own, side(now));
    now
}

/// A second way in would count the thread twice, and a second way out says
/// that the Worker has lost track of it.
fn expect(thread: &Process, is_in: bool) -> Result<(), Refusal> {
    if thread.in_turn().is(InTurn::Out) == is_in {
        return Err(Errno::EINVAL.into());
    }
    Ok(())
}

/// The thread stores nothing more. What it says of itself and its count
/// change together, so whoever goes on after a cut finds both or neither, and
/// a second call finds it out. An older turn empties before the next one
/// begins, so even or odd is enough to name the count.
pub(crate) fn take_back(locked: Locked, thread: &Process) {
    let (Some(memory), Some(side)) = (memory_of(thread).get(), thread.in_turn().get()) else {
        return;
    };
    let count = match side {
        InTurn::Out => return,
        InTurn::Even => memory.row().in_turn(),
        InTurn::Odd => memory.row().in_next(),
    };
    let mut notes = locked.notes();
    notes.note(count);
    let own = notes.note(thread.in_turn());
    let marked = notes.mark();
    count.without_lock().count(-1);
    marked.put(own, InTurn::Out);
}

/// Nobody runs in this memory. The process that had it is out as well.
pub(super) fn reset(locked: Locked, process: &Process, memory: MemoryId) {
    for count in [memory.row().in_turn(), memory.row().in_next()] {
        locked.set(count, 0);
        locked.confirm(count);
    }
    forget(locked, process);
}

/// The counts of its memory go as a whole, with this one's part in them.
pub(super) fn forget(locked: Locked, process: &Process) {
    if !process.in_turn().is(InTurn::Out) {
        locked.set(process.in_turn(), InTurn::Out);
    }
}

/// The newest turn that nobody is in from before it. Every store from before
/// the answer is visible, even across turn zero. The caller has gone out, or
/// it would hold up the turn itself.
fn since(locked: Locked, memory: MemoryId) -> u32 {
    let turn = memory.row().turn();
    let now = turn.load();
    if inside(memory, now.wrapping_sub(1)).load() != 0 {
        return now.wrapping_sub(1);
    }
    let next = now.wrapping_add(1);
    let mut notes = locked.notes();
    notes.note(turn);
    notes.mark();
    turn.without_lock().store(next);
    if inside(memory, now).load() == 0 {
        return next;
    }
    now
}

/// Out, a sample of the turn, and in again. Nobody comes between them, so the
/// sample is at most one turn older than the one that the thread is in, and
/// stays so until it goes out. Its row says where it was, whatever the Worker
/// remembers. So the call can be made once more, which costs a turn at most.
fn renew(locked: Locked, thread: &Process, memory: MemoryId) -> (u32, u32) {
    take_back(locked, thread);
    let sample = since(locked, memory);
    (enter(locked, thread, memory), sample)
}

#[unsafe(no_mangle)]
pub extern "C" fn mapping_turn(caller: u32, action: i32, value: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let action = Turn::from_number(action).ok_or(Errno::EINVAL)?;
        let memory = me.process.memory().get().ok_or(Errno::ENOTSUP)?;
        if action != Turn::Torn {
            intact(locked.quiet(), memory)?;
        }
        let row = memory.row();
        let turn = match action {
            Turn::In => {
                expect(me.thread, false)?;
                enter(locked, me.thread, memory)
            }
            Turn::Out => {
                expect(me.thread, true)?;
                take_back(locked, me.thread);
                row.turn().load()
            }
            Turn::Renew => {
                let (turn, sample) = renew(locked, me.thread, memory);
                me.area().stage().put_long(SLOT, sample.into());
                turn
            }
            Turn::Start => {
                locked.set(row.notes(), value);
                row.turn().load()
            }
            Turn::Torn => {
                recovery::interrupted(locked, memory);
                row.turn().load()
            }
        };
        me.area().stage().put_long(0, turn.into());
        Ok(())
    })
    .into()
}

// Finding copies

fn bytes(part: MemoryObjectId) -> u32 {
    part.part().pieces().get() * PIECE
}

fn filled(id: MemoryMapId) -> bool {
    id.row().flags().load() & flags::FILLED != 0
}

pub(crate) fn find(_: Quiet, memory: MemoryId, address: u32, size: u32) -> Option<MemoryMapId> {
    Maps::all(memory).find(|&id| {
        let Some(offset) = address.checked_sub(id.row().address().get()) else {
            return false;
        };
        filled(id)
            && size != 0
            && offset
                .checked_add(size)
                .is_some_and(|end| end <= bytes(part_of(id)))
    })
}

#[inline(always)]
fn member(memory: MemoryId, reference: u32) -> Result<MemoryMapId, Errno> {
    if !(1..=MemoryMapId::MOST).contains(&reference) {
        return Err(Errno::EINVAL);
    }
    let id = MemoryMapId::at(reference - 1);
    let row = id.row();
    if row.part().is(None) || !row.memory().is(Some(memory)) {
        return Err(Errno::EAGAIN);
    }
    Ok(id)
}

/// Only trusted callers see the stage. Capture all cursors before yielding.
fn describe(me: Caller, map: Option<MemoryMapId>) -> i32 {
    let Some(id) = map else {
        return 0;
    };
    let row = id.row();
    let part = part_of(id);
    let stage = me.area().stage();
    stage.put_long(0, part.word() as u64);
    stage.put_long(SLOT, row.address().get().into());
    stage.put_long(2 * SLOT, row.twin().get().into());
    stage.put_long(3 * SLOT, bytes(part).into());
    stage.put_long(4 * SLOT, row.flags().load().into());
    stage.put_long(5 * SLOT, row.seen().load_long());
    stage.put_long(6 * SLOT, row.brought().load().into());
    stage.put_long(7 * SLOT, part.part().brings().load_long());
    id.word()
}

#[unsafe(no_mangle)]
pub extern "C" fn mapping_find(caller: u32, address: u32, size: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| -> Result<_, Refusal> {
        let memory = me.process.memory().get().ok_or(Errno::ENOTSUP)?;
        if memory.row().maps().is(None) {
            return Ok(0);
        }
        intact(locked.quiet(), memory)?;
        Ok(describe(me, find(locked.quiet(), memory, address, size)))
    })
    .map_or_else(Answer::from, Answer::from_number)
}

/// Continue at the link itself. Restarting at the head for each row would
/// make a turn check quadratic in the number of mapped parts.
fn next(caller: u32, after: u32, all: bool) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| -> Result<_, Refusal> {
        let memory = current(locked.quiet(), me)?;
        let mut link = memory.row().maps();
        if after != 0 {
            link = member(memory, after)?.row().next_of_memory();
        }
        for _ in 0..MemoryMapId::MOST {
            let Some(id) = link.get() else {
                return Ok(0);
            };
            if all || filled(id) {
                return Ok(describe(me, Some(id)));
            }
            link = id.row().next_of_memory();
        }
        Ok(0)
    })
    .map_or_else(Answer::from, Answer::from_number)
}

#[unsafe(no_mangle)]
pub extern "C" fn mapping_next(caller: u32, after: u32) -> Answer {
    next(caller, after, false)
}

#[unsafe(no_mangle)]
pub extern "C" fn mapping_copy(caller: u32, after: u32) -> Answer {
    next(caller, after, true)
}

// Who can exchange a part

/// What `Busy` says while nobody has the part.
pub(super) const UNHELD: i32 = 0;

pub(super) fn known(part: MemoryObjectId, owner: Owner) -> &'static Word<u32> {
    let [low, high, other] = part.part().known();
    match owner.index() / u32::BITS {
        0 => low,
        1 => high,
        _ => other,
    }
}

pub(crate) fn holds(_: Quiet, owner: Owner, part: MemoryObjectId) -> bool {
    part.row().kind().is(MemoryObjectKind::Part) && part.part().busy().load() == owner.word()
}

/// Busy protects the bytes outside the kernel. Once released it cannot be
/// put back by an undo, even when the releasing Worker dies before returning.
fn unlock(owner: Owner, part: MemoryObjectId) -> bool {
    let busy = part.part().busy();
    if busy.load() != owner.word() || !busy.without_lock().replace(owner.word(), UNHELD) {
        return false;
    }
    busy.notify(u32::MAX);
    true
}

pub(crate) fn release(_: Quiet, owner: Owner, part: MemoryObjectId) -> bool {
    part.row().kind().is(MemoryObjectKind::Part) && unlock(owner, part)
}

fn usable(quiet: Quiet, me: Caller, part: MemoryObjectId) -> Result<(), Refusal> {
    if me.worker != Owner::PAGE
        && me.worker != Owner::DISK
        && let Some(memory) = me.process.memory().get()
    {
        intact(quiet, memory)?;
    }
    if !part.row().kind().is(MemoryObjectKind::Part)
        || !matches!(
            part.part().state().get(),
            Some(PartState::Ready | PartState::Full)
        )
    {
        return Err(Errno::EAGAIN.into());
    }
    // The page owns the buffer itself. Only recipients have Known bits.
    if me.worker != Owner::PAGE
        && known(part, me.worker).get() & 1u32.wrapping_shl(me.worker.index()) == 0
    {
        return Err(Errno::EAGAIN.into());
    }
    Ok(())
}

#[unsafe(no_mangle)]
pub extern "C" fn mapping_busy(caller: u32, reference: u32, action: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    let Some(action) = Busy::from_number(action) else {
        return Refusal::from(Errno::EINVAL).into();
    };
    if !(1..=MemoryObjectId::MOST).contains(&reference) {
        return Refusal::from(Errno::EINVAL).into();
    }
    let part = MemoryObjectId::at(reference - 1);
    let busy = part.part().busy();
    // A held part cannot be freed until Busy is clear. Releasing must not
    // wait on a different Worker that has the kernel lock.
    if action == Busy::Release {
        if lock::is_retired(me.worker) {
            return Refusal::Busy.into();
        }
        if part.row().kind().load() != Some(MemoryObjectKind::Part) || !unlock(me.worker, part) {
            return Refusal::from(Errno::EPERM).into();
        }
        return Answer::from_number(0);
    }
    // Take Busy first. A delivered buffer pins its row via Known. After any
    // wait the locked check must still precede the first access to its bytes.
    let took = action == Busy::Take
        && part.row().kind().load() == Some(MemoryObjectKind::Part)
        && busy.without_lock().replace(UNHELD, me.worker.word());
    let answer: Result<_, Refusal> = lock::with(&mut outside, me.worker, |locked| {
        usable(locked.quiet(), me, part)?;
        let holder = busy.load();
        if action == Busy::Check || took {
            return (holder == me.worker.word())
                .then_some(0)
                .ok_or(Errno::EPERM.into());
        }
        if holder == me.worker.word() {
            return Err(Errno::EDEADLK.into());
        }
        if holder == UNHELD {
            return Err(Errno::EAGAIN.into());
        }
        Ok(holder)
    });
    if took && answer.is_err() {
        unlock(me.worker, part);
    }
    answer.map_or_else(Answer::from, Answer::from_number)
}

/// Whether another thread can have written into this copy. A member of a
/// group has company also when each of them has one thread.
#[inline(always)]
fn has_company(_: Quiet, me: Caller) -> bool {
    !me.is_alone() || group_of(me.process).is_some()
}

/// Only the scan before a call has a sample. A thread may have overwritten a
/// newer note with the preceding turn, even if that thread has since left. So
/// with company Brought stays one turn behind the sample. An exchange that
/// waited can take Brought back past that of a sibling, which only makes the
/// next one look at more. A newer turn than the sample would hide a store.
#[unsafe(no_mangle)]
pub extern "C" fn mapping_exchange(
    caller: u32,
    map: u32,
    seen: u64,
    brought: u32,
    advance: bool,
) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let memory = current(locked.quiet(), me)?;
        let id = member(memory, map)?;
        let part = part_of(id);
        if !holds(locked.quiet(), me.worker, part) {
            return Err(Errno::EPERM.into());
        }
        if !filled(id)
            || !part.part().state().is(PartState::Full)
            || part.part().brings().load_long() != seen
        {
            return Err(Errno::EAGAIN.into());
        }
        let row = id.row();
        let company = u32::from(has_company(locked.quiet(), me));
        let mut notes = locked.notes();
        if advance {
            notes.note(row.brought());
        }
        notes.note(row.seen());
        notes.mark();
        // Busy orders publishers. Atomic stores also publish to threads
        // deciding whether they need to take Busy at all on entry.
        if advance {
            row.brought()
                .without_lock()
                .store(brought.wrapping_sub(company));
        }
        row.seen().without_lock().store_long(seen);
        Ok(())
    })
    .into()
}
