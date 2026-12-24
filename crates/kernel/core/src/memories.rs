//! The shared memories of programs with threads. An engine may never give one back, so they are used again by programs that come
//! later. A Worker can use only those that somebody has sent it.
use crate::calls::begin;
use abi::layout::MemoryState;
use abi::{Answer, Refusal};
use ground::Cut;
use ground::free::Fresh;
use ground::ids::{MemoryId, Slot, WorkerId};
use ground::lock::{self, Locked};
use ground::tables::processes::{Memory, Process};
use ground::word::Word;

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
/// The program of a process no longer runs in its memory.
pub fn free_memory(me: Locked, process: &Process) {
    if let Some(memory) = process.memory().get() {
        me.set(memory.row().state(), MemoryState::Free);
        me.set(process.memory(), None);
    }
}
/// The Worker may still write into the memory of this process, so no other program gets it yet.
pub fn lose_memory(me: Locked, process: &Process, gone: WorkerId) {
    if let Some(memory) = process.memory().get() {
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
        free_memory(locked, me.process);
        Ok::<_, Refusal>(())
    })
    .into()
}
/// Gives the process a free memory that this Worker has, if there is one of those in `preferred`, where each has a bit. What was in
/// it is still there. Its number and one more, or 0 for none.
#[unsafe(no_mangle)]
pub extern "C" fn take_memory(caller: u32, preferred: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let is_free = |memory: &MemoryId| {
            let row = memory.row();
            // A Worker that was told to stop may still write into one that it has lost.
            let is_lost = !row.lost().at(0).is(0) || !row.lost().at(1).is(0);
            row.state().is(MemoryState::Free) && !is_lost && has_memory(me.worker, Some(*memory))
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
            locked.set(me.process.memory(), Some(memory));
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
        put_bit(locked, memory.row().known(), me.worker.index(), true);
        locked.set(memory.row().state(), MemoryState::Used);
        locked.set(me.process.memory(), Some(memory));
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
        put_bit(locked, known, me.worker.index(), true);
        Ok::<_, Refusal>(())
    })
    .into()
}
/// A child borrows the memory of its parent, which gets another one when it goes on, or a parent gets its own back.
#[unsafe(no_mangle)]
pub extern "C" fn pass_memory(caller: u32, to: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let own = me.thread.memory();
        locked.set(Slot::at(to).row().memory(), own.get());
        locked.set(own, None);
        Ok::<_, Refusal>(())
    })
    .into()
}
