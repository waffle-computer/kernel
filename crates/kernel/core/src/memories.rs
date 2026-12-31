//! The shared memories of programs with threads. An engine may never give one back, so they are used again by programs that come
//! later. A Worker can use only those that somebody has sent it.
use crate::calls::{Caller, begin, worker_of};
use crate::mappings::{fork, gate, lifecycle};
use crate::memory_groups::{group_of, leave_group};
use abi::layout::MemoryState;
use abi::mappings::INITIAL_TURN;
use abi::{Answer, Refusal};
use ground::Cut;
use ground::free::Fresh;
use ground::ids::{MemoryId, Slot, WorkerId};
use ground::lock::{self, Locked, Quiet};
use ground::tables::global;
use ground::tables::processes::{Memory, Process, Resident};
use ground::word::Word;

/// The page publishes changes to its budget even while a Worker has the lock.
/// Zero means no limit. The signed table reader subtracts one from the stored word.
#[unsafe(no_mangle)]
pub extern "C" fn limit_memories(pages: f64) {
    let limit = pages.clamp(0.0, f64::from(i32::MAX - 1));
    global::memory_limit()
        .without_lock()
        .store((limit + 1.0) as u32);
}

/// This Worker has so many pages more, or fewer. Answers how many it has then. Only it writes the word, so it needs no lock. It is there until the Worker has
/// provably stopped, because its memory is in use until then.
#[unsafe(no_mangle)]
pub extern "C" fn count_memory(caller: u32, pages: i32) -> i32 {
    worker_of(caller).row().pages().without_lock().count(pages)
}
/// The same for how many memories those pages are in.
#[unsafe(no_mangle)]
pub extern "C" fn count_memories(caller: u32, change: i32) -> i32 {
    worker_of(caller)
        .row()
        .memories()
        .without_lock()
        .count(change)
}
/// Counts so many pages more, unless all programs would then have more than `most` with the memories that threads share. Two that ask
/// at once may both hear no.
#[unsafe(no_mangle)]
pub extern "C" fn reserve_memory(caller: u32, pages: i32, most: u32) -> bool {
    count_memory(caller, pages);
    // The Workers come first: what somebody is counting for a shared memory leaves this number once it is in the other one.
    let held = WorkerId::first(WorkerId::MOST).map(|worker| worker.row().pages().load());
    let has_room = held.fold(0, u32::wrapping_add).wrapping_add(shared_held()) <= most;
    if !has_room {
        count_memory(caller, pages.wrapping_neg());
    }
    has_room
}
/// How many pages all shared memories have, with what is kept for some.
fn shared_held() -> u32 {
    let counts = MemoryId::first(MemoryId::MOST).map(|memory| memory.row().counts().load());
    counts.fold(0, u32::wrapping_add)
}
/// How much of a memory its program has. A program with one thread says so itself.
#[unsafe(no_mangle)]
pub extern "C" fn set_memory_pages(memory: u32, pages: u32) {
    MemoryId::at(memory)
        .row()
        .pages()
        .without_lock()
        .store(pages);
}
/// The same when several threads may ask at once: only if it is still as large as `from`. Whether it was.
#[unsafe(no_mangle)]
pub extern "C" fn grow_memory(memory: u32, from: u32, to: u32) -> bool {
    MemoryId::at(memory)
        .row()
        .pages()
        .without_lock()
        .replace(from, to)
}
/// Asks all other Workers to give up what they only keep, once for each time that somebody asks. `is_exhausted` when the engine had
/// no memory. Answers how often that has been asked.
#[unsafe(no_mangle)]
pub extern "C" fn starve(caller: u32, is_exhausted: bool) -> i32 {
    let (me, mut outside) = begin(caller);
    let asked = if is_exhausted {
        global::exhausted()
    } else {
        global::starving()
    };
    let count = asked.without_lock().add_one();
    lock::wake_everybody(&mut outside, me.worker);
    count
}

/// Whether the bit with this number is set.
#[inline(always)]
pub fn has_bit<const WORDS: usize>(words: &[Word<u32>; WORDS], number: u32) -> bool {
    words.at(number / u32::BITS).get() & 1u32.wrapping_shl(number) != 0
}
#[inline(always)]
pub fn put_bit<const WORDS: usize>(me: Locked, words: &[Word<u32>; WORDS], number: u32, on: bool) {
    let word = words.at(number / u32::BITS);
    let bit = 1u32.wrapping_shl(number);
    let others = word.get() & !bit;
    me.set(word, if on { others | bit } else { others });
}
/// Everybody has none.
#[inline(always)]
pub fn has_memory(worker: WorkerId, memory: Option<MemoryId>) -> bool {
    memory.is_none_or(|memory| has_bit(memory.row().known(), worker.index()))
}
/// The word that says in which shared memory a thread runs. All threads of a process share one, so it is in the row of the process.
/// Everybody asks here for it, so that this is the place where a thread could get a memory of its own.
#[inline(always)]
pub fn memory_of(thread: &Process) -> &'static Word<Resident> {
    thread.home().get().row().memory()
}
/// Whether nobody else can look into the memory of a program while it is in this call. The answer stays so until the call is over:
/// only the thread that is in it could begin another one, or a group.
///
/// - A child that has begun no program of its own may be in the memory of its parent, which goes on with what is there when the child
///   breaks down in the middle of a call.
/// - A thread whose Worker was told to stop doesn't count any more, but may still run in the memory until that Worker has stopped for
///   good.
#[inline(always)]
pub fn has_memory_alone(_: Quiet, me: Caller) -> bool {
    // The lock makes the live count reliable here. Once the last sibling leaves, a long read can copy directly again.
    !me.has_threads() && me.thread.home().is(me.slot) && !is_open_to_others(me.process)
}
/// The same for others than its own threads that count.
#[inline(never)]
fn is_open_to_others(process: &Process) -> bool {
    process.executed().is(0)
        || process.memory().get().is_some_and(is_lost)
        || group_of(process).is_some()
}
/// Whether a Worker that was told to stop may still run in it.
#[inline(always)]
fn is_lost(memory: MemoryId) -> bool {
    let lost = memory.row().lost();
    !lost.at(0).is(0) || !lost.at(1).is(0)
}
/// The program of a process no longer runs in its memory. One that it shares is free when all others have left it too.
pub fn free_memory(me: Locked, home: Slot) {
    let process = home.row();
    if group_of(process).is_some() {
        return leave_group(me, home);
    }
    let own = memory_of(process);
    if let Some(memory) = own.get() {
        me.set(memory.row().state(), MemoryState::Free);
        me.set(own, None);
    }
}
/// The only place where what was kept for a process goes back. The row of a memory that nobody has made is free again.
pub fn free_kept(me: Locked, home: Slot) {
    let own = home.row().kept_memory();
    let Some(memory) = own.get() else {
        return;
    };
    let row = memory.row();
    let size = row.size().get();
    let state = if size == 0 {
        MemoryState::None
    } else {
        MemoryState::Free
    };
    me.set(row.state(), state);
    me.set(row.counts(), size);
    me.set(own, None);
}
/// The Worker may still write into the memory of this thread, and into the one that is kept for it, so no other program gets them yet.
pub fn lose_memory(me: Locked, thread: &Process, gone: WorkerId) {
    let kept = thread.home().get().row().kept_memory();
    for memory in [memory_of(thread).get(), kept.get()].into_iter().flatten() {
        put_bit(me, memory.row().lost(), gone.index(), true);
    }
}
/// The Worker is gone, and its memories with it.
pub fn forget_memories(me: Locked, gone: WorkerId) {
    for memory in MemoryId::first(MemoryId::MOST) {
        let row = memory.row();
        // One that was only kept is nobody's by now, and still has the mark.
        if row.state().is(MemoryState::None) && !has_bit(row.lost(), gone.index()) {
            continue;
        }
        put_bit(me, row.known(), gone.index(), false);
        if has_bit(row.lost(), gone.index()) {
            gate::wake_members(me, memory);
            put_bit(me, row.lost(), gone.index(), false);
        }
        me.savepoint();
    }
}
#[unsafe(no_mangle)]
pub extern "C" fn release_memory(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        lifecycle::detach(locked, me.process);
        free_memory(locked, me.thread.home().get());
        Ok::<_, Refusal>(())
    })
    .into()
}
/// What a program needs to run in a memory of its own, in pages. `useful` and `preferred` have a bit for each memory that will do.
#[derive(Clone, Copy)]
struct Needs {
    useful: u32,
    preferred: u32,
    /// What it has there at first, and what it may have when the memory is new. The engine may add so many more to each.
    pages: u32,
    most: u32,
    spare: u32,
}
/// So many pages all shared memories may have together, and so many all programs.
#[derive(Clone, Copy)]
struct Room {
    shared: u32,
    all: u32,
}
/// The best of the memories that nobody has. One that is too small has to grow.
fn best_free(worker: WorkerId, needs: Needs) -> Option<MemoryId> {
    let points = |memory: MemoryId| {
        let size = memory.row().size().get();
        if size < needs.pages {
            size
        } else {
            needs.pages + has_number(needs.preferred, memory) as u32
        }
    };
    MemoryId::first(MemoryId::MOST)
        .rev()
        .filter(|&memory| memory.row().state().is(MemoryState::Free) && !is_lost(memory))
        .filter(|&memory| has_number(needs.useful, memory) && has_memory(worker, Some(memory)))
        .max_by_key(|&memory| points(memory))
}
fn has_number(set: u32, memory: MemoryId) -> bool {
    set & 1u32.wrapping_shl(memory.index()) != 0
}
/// Whether the page lets shared memories become `more` pages larger, of which each may get so many to `spare`.
fn may_become(more: u32, spare: u32) -> bool {
    let Some(limit) = global::memory_limit().load().checked_sub(1) else {
        return true;
    };
    let made = MemoryId::first(MemoryId::MOST)
        .map(MemoryId::row)
        .filter(|row| !row.state().is(MemoryState::None))
        .map(|row| row.maximum().get().wrapping_add(spare));
    made.fold(more, u32::saturating_add) <= limit
}
/// Counts `more` pages for this Worker, if there is `room` for them. Once they are in the table, [`count_in_table`] ends that. So whoever
/// takes memory without the lock finds them there or here.
fn hold_room(locked: Locked, me: Caller, more: u32, room: Room) -> bool {
    if more == 0 {
        return true;
    }
    if shared_held().saturating_add(more) > room.shared {
        return false;
    }
    // Only a note of what it is now, so that nothing stays counted when this call is cut off.
    let mine = me.worker.as_worker().row().pages();
    locked.set(mine, mine.get());
    reserve_memory(me.number(), more as i32, room.all)
}
fn count_in_table(me: Caller, more: u32) {
    if more > 0 {
        count_memory(me.number(), (more as i32).wrapping_neg());
    }
}
/// Keeps for the process a memory in which it can have what it needs: one that nobody has, or a row for a new one. What was kept for
/// it before is changed instead. Whether there was room for that. If not, nothing is changed.
#[unsafe(no_mangle)]
pub extern "C" fn keep_memory(
    caller: u32,
    useful: u32,
    preferred: u32,
    pages: u32,
    most: u32,
    spare: u32,
    tables: u32,
    shared: u32,
    all: u32,
) -> Answer {
    let (me, mut outside) = begin(caller);
    let needs = Needs {
        useful,
        preferred,
        pages,
        most,
        spare,
    };
    lock::with(&mut outside, me.worker, |locked| {
        Ok::<_, Refusal>(keep(locked, me, needs, tables, Room { shared, all }))
    })
    .into()
}
fn keep(locked: Locked, me: Caller, needs: Needs, tables: u32, room: Room) -> bool {
    let kept = me.process.kept_memory();
    let before = kept.get();
    let unused = || {
        MemoryId::first(MemoryId::MOST).find(|memory| memory.row().state().is(MemoryState::None))
    };
    // A memory that is there is better than one that has to be made.
    let made = before.filter(|memory| memory.row().size().get() != 0);
    let found = made.or_else(|| best_free(me.worker.as_worker(), needs));
    let Some(memory) = found.or(before).or_else(unused) else {
        return false;
    };
    let another = before.filter(|&before| before != memory);
    let row = memory.row();
    let is_unused = row.state().is(MemoryState::None);
    let (size, had) = if is_unused {
        (0, 0)
    } else {
        (
            row.size().get(),
            row.maximum().get().wrapping_add(needs.spare),
        )
    };
    let maximum = if size == 0 {
        needs.most
    } else {
        row.maximum().get()
    };
    let more = maximum.wrapping_add(needs.spare).saturating_sub(had);
    if more > 0 && !may_become(more, needs.spare) {
        return false;
    }
    let counts = size.max(needs.pages).saturating_add(tables);
    let theirs = another.map_or(0, |another| another.row().counts().get());
    let counted = row.counts().get().saturating_add(theirs);
    let more = counts.saturating_sub(counted);
    if !hold_room(locked, me, more, room) {
        return false;
    }
    if let Some(new) = Fresh::of(locked.quiet(), memory) {
        new.clear(locked.quiet());
        locked.fill(new.field(Memory::turn), INITIAL_TURN);
    }
    locked.set(row.state(), MemoryState::Kept);
    locked.set(row.maximum(), maximum);
    locked.set(row.counts(), counts);
    if another.is_some() {
        free_kept(locked, me.thread.home().get());
    }
    locked.set(kept, Some(memory));
    count_in_table(me, more);
    true
}
/// This Worker has made the memory that is kept for the process, with so many pages.
#[unsafe(no_mangle)]
pub extern "C" fn made_memory(caller: u32, pages: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        if let Some(memory) = me.process.kept_memory().get() {
            let row = memory.row();
            locked.set(row.size(), pages);
            put_bit(locked, row.known(), me.worker.as_worker().index(), true);
        }
        Ok::<_, Refusal>(())
    })
    .into()
}
/// The process begins or goes on in the memory that was kept for it.
#[unsafe(no_mangle)]
pub extern "C" fn use_memory(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let kept = me.process.kept_memory();
        if let Some(memory) = kept.get() {
            let row = memory.row();
            fork::install(locked, me.process, memory);
            locked.set(me.process.memory(), Some(memory));
            locked.set(kept, None);
            locked.set(row.state(), MemoryState::Used);
            locked.set(row.counts(), row.size().get());
        }
        Ok::<_, Refusal>(())
    })
    .into()
}
/// The process needs no longer what was kept for it.
#[unsafe(no_mangle)]
pub extern "C" fn give_up_memory(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        free_kept(locked, me.thread.home().get());
        Ok::<_, Refusal>(())
    })
    .into()
}
/// What is kept for the process is for another one from now on, which has nothing yet.
#[unsafe(no_mangle)]
pub extern "C" fn pass_kept(caller: u32, to: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let own = me.process.kept_memory();
        let target = Slot::at(to).row().home().get().row().kept_memory();
        if let Some(memory) = own.get()
            && target.is(None)
        {
            locked.set(target, Some(memory));
            locked.set(own, None);
        }
        Ok::<_, Refusal>(())
    })
    .into()
}
/// Count exactly what the engine will add, including other threads' pending growths in the limits.
#[unsafe(no_mangle)]
pub extern "C" fn count_growth(
    caller: u32,
    memory: u32,
    delta: u32,
    shared: u32,
    pages: u32,
    small: u32,
    spare: u32,
) -> Answer {
    let (me, mut outside) = begin(caller);
    let row = MemoryId::at(memory).row();
    lock::with(&mut outside, me.worker, |locked| {
        let size = row.size().get().saturating_add(delta);
        let had = row.counts().get();
        let counts = had.max(size);
        let all = if size > small {
            pages.saturating_sub(spare)
        } else {
            pages
        };
        if !hold_room(locked, me, counts - had, Room { shared, all }) {
            return Ok::<_, Refusal>(false);
        }
        locked.set(row.size(), size);
        locked.set(row.counts(), counts);
        count_in_table(me, counts - had);
        Ok(true)
    })
    .into()
}
/// The engine refused this growth. Leave other threads' pages and any reservation for a fork in place.
#[unsafe(no_mangle)]
pub extern "C" fn undo_growth(caller: u32, memory: u32, delta: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let row = MemoryId::at(memory).row();
    lock::with(&mut outside, me.worker, |locked| {
        let size = row.size().get().saturating_sub(delta);
        locked.set(row.size(), size);
        if !row.state().is(MemoryState::Kept) {
            locked.set(row.counts(), size);
        }
        Ok::<_, Refusal>(())
    })
    .into()
}
/// This Worker has received that memory.
#[unsafe(no_mangle)]
pub extern "C" fn learn_memory(caller: u32, memory: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let known = MemoryId::at(memory).row().known();
        put_bit(locked, known, me.worker.as_worker().index(), true);
        Ok::<_, Refusal>(())
    })
    .into()
}
/// A child borrows the memory of its parent, which gets another one when it goes on, or a parent gets its own back. Whoever gets it
/// needs no longer what was kept for it.
#[unsafe(no_mangle)]
pub extern "C" fn pass_memory(caller: u32, to: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let target = Slot::at(to).row().home().get();
        if me.process.memory().get().is_some() || me.process.pending_maps().get().is_some() {
            free_kept(locked, target);
            lifecycle::pass(locked, me.thread.home().get(), target);
        }
        Ok::<_, Refusal>(())
    })
    .into()
}
