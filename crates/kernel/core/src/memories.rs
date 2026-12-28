//! The shared memories of programs with threads. An engine may never give one back, so they are used again by programs that come
//! later. A Worker can use only those that somebody has sent it.
use crate::calls::{Caller, begin, worker_of};
use crate::memory_groups::{group_of, leave_group};
use abi::layout::MemoryState;
use abi::{Answer, Refusal};
use ground::Cut;
use ground::free::Fresh;
use ground::ids::{MemoryId, Slot, WorkerId};
use ground::lock::{self, Locked, Quiet};
use ground::tables::global;
use ground::tables::processes::{Memory, Process};
use ground::word::{OrZero, Word};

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
/// Counts so many pages more, unless all Workers together would then have more than `most`. Two that ask at once may both hear no.
#[unsafe(no_mangle)]
pub extern "C" fn reserve_memory(caller: u32, pages: i32, most: u32) -> bool {
    count_memory(caller, pages);
    let held = WorkerId::first(WorkerId::MOST).map(|worker| worker.row().pages().load());
    let has_room = held.fold(0, u32::wrapping_add) <= most;
    if !has_room {
        count_memory(caller, pages.wrapping_neg());
    }
    has_room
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
pub fn memory_of(thread: &Process) -> &'static Word<OrZero<MemoryId>> {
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
/// The Worker may still write into the memory of this thread, so no other program gets it yet.
pub fn lose_memory(me: Locked, thread: &Process, gone: WorkerId) {
    if let Some(memory) = memory_of(thread).get() {
        put_bit(me, memory.row().lost(), gone.index(), true);
    }
}
/// The Worker is gone, and its memories with it.
pub fn forget_memories(me: Locked, gone: WorkerId) {
    for memory in MemoryId::first(MemoryId::MOST) {
        let row = memory.row();
        if row.state().is(MemoryState::None) {
            continue;
        }
        put_bit(me, row.known(), gone.index(), false);
        put_bit(me, row.lost(), gone.index(), false);
        me.savepoint();
    }
}
#[unsafe(no_mangle)]
pub extern "C" fn release_memory(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        free_memory(locked, me.thread.home().get());
        Ok::<_, Refusal>(())
    })
    .into()
}
/// Gives the process a free memory that this Worker has, if there is one of those in `preferred`, where each has a bit. What was in
/// it is still there. Its number and one more, or 0 for none.
#[unsafe(no_mangle)]
pub extern "C" fn take_memory(caller: u32, preferred: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let worker = me.worker.as_worker();
    lock::with(&mut outside, me.worker, |locked| {
        let is_free = |memory: &MemoryId| {
            let row = memory.row();
            row.state().is(MemoryState::Free)
                && !is_lost(*memory)
                && has_memory(worker, Some(*memory))
        };
        let is_preferred = |memory: &MemoryId| preferred & 1u32.wrapping_shl(memory.index()) != 0;
        let mut free = MemoryId::first(MemoryId::MOST).filter(is_free);
        let first = free.next();
        let found = first
            .filter(is_preferred)
            .or_else(|| free.find(is_preferred))
            .or(first);
        if let Some(memory) = found {
            locked.set(memory.row().state(), MemoryState::Used);
            locked.set(memory_of(me.thread), Some(memory));
        }
        Ok::<_, Refusal>(found)
    })
    .into()
}
/// A number for a memory that this Worker has made for the process: one more than that, or 0 when there are too many.
#[unsafe(no_mangle)]
pub extern "C" fn add_memory(caller: u32, maximum: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let found =
            MemoryId::first(MemoryId::MOST).find_map(|memory| Fresh::of(locked.quiet(), memory));
        let Some(new) = found else {
            return Ok::<_, Refusal>(None);
        };
        let memory = new.id();
        new.clear(locked.quiet());
        locked.fill(new.field(Memory::maximum), maximum);
        put_bit(
            locked,
            memory.row().known(),
            me.worker.as_worker().index(),
            true,
        );
        locked.set(memory.row().state(), MemoryState::Used);
        locked.set(memory_of(me.thread), Some(memory));
        Ok(Some(memory))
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
/// A child borrows the memory of its parent, which gets another one when it goes on, or a parent gets its own back.
#[unsafe(no_mangle)]
pub extern "C" fn pass_memory(caller: u32, to: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let own = memory_of(me.thread);
        locked.set(memory_of(Slot::at(to).row()), own.get());
        locked.set(own, None);
        Ok::<_, Refusal>(())
    })
    .into()
}
