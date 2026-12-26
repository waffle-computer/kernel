//! How long programs have run, in hundredths of a millisecond. A word of 32 bits begins again at 0 after 12 hours, so a byte beside
//! it says how long it is at least. `long-times.ts` has the same for TypeScript, and says why the time of a thread that runs can be
//! read without the lock. What ended threads and children leave comes at once, so it is read with the lock or in a quiet view.
use crate::calls::begin;
use crate::signals::threads_of;
use abi::layout::{LongTime, long_time};
use abi::times::Milliseconds;
use abi::{Answer, Numbered, Refusal};
use ground::ids::Slot;
use ground::lock::{self, Locked, Quiet};
use ground::tables::processes::Process;
use ground::word::Word;

const BYTE: u32 = 0xff;
const UNITS_PER_MS: f64 = 100.0;

/// Puts onto the stage how long the caller has run, or with `is_whole` all threads of its process. Its Worker has counted until now
/// before that, and others until they last waited.
#[unsafe(no_mangle)]
pub extern "C" fn run_time(caller: u32, is_whole: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    let units = if is_whole == 0 {
        Ok(time_of(me.thread, LongTime::Cpu))
    } else {
        lock::with(&mut outside, me.worker, |locked| {
            Ok::<_, Refusal>(time_together(locked.quiet(), me.thread.home().get()))
        })
    };
    let told = units.map(|units| me.tell_time(0, Milliseconds(units as f64 / UNITS_PER_MS)));
    told.into()
}
/// Puts onto the stage how long the children have run that the caller's process has waited for, with those that they waited for, in
/// the units of the tables.
#[unsafe(no_mangle)]
pub extern "C" fn children_time(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |_| {
        let time = time_of(me.process, LongTime::Children);
        me.area().stage().put_long(0, time);
        Ok::<_, Refusal>(())
    })
    .into()
}
/// How long all threads of a process have run, also those that have left.
#[inline(always)]
pub fn time_together(quiet: Quiet, home: Slot) -> u64 {
    let past = time_of(home.row(), LongTime::Past);
    threads_of(quiet, home).fold(past, |sum, thread| {
        sum + time_of(thread.row(), LongTime::Cpu)
    })
}

#[inline(always)]
pub fn time_of(row: &Process, which: LongTime) -> u64 {
    let least = least_of(steps_of(row, which));
    least + u64::from(word_of(row, which).get().wrapping_sub(least as u32))
}
#[inline(always)]
pub fn set_time(me: Locked, row: &Process, which: LongTime, time: u64) {
    me.set(word_of(row, which), time as u32);
    let before = steps_of(row, which);
    if (least_of(before)..least_of(before + 1) + MARGIN).contains(&time) {
        return;
    }
    let steps = (time.saturating_sub(MARGIN) / STEP).min(MOST_STEPS) as u32;
    let others = row.long_times().get() & !(BYTE << shift_of(which));
    me.set(row.long_times(), others | steps << shift_of(which));
}
#[inline(always)]
pub fn add_time(me: Locked, row: &Process, which: LongTime, more: u64) {
    set_time(me, row, which, time_of(row, which) + more);
}

const STEP: u64 = long_time::STEP as u64;
const MARGIN: u64 = long_time::MARGIN as u64;
const MOST_STEPS: u64 = long_time::MOST_STEPS as u64;
#[inline(always)]
fn least_of(steps: u32) -> u64 {
    u64::from(steps) * STEP
}
#[inline(always)]
fn steps_of(row: &Process, which: LongTime) -> u32 {
    row.long_times().get() >> shift_of(which) & BYTE
}
#[inline(always)]
fn shift_of(which: LongTime) -> u32 {
    which.number() as u32 * u8::BITS
}
#[inline(always)]
fn word_of(row: &Process, which: LongTime) -> &Word<u32> {
    match which {
        LongTime::Cpu => row.cpu(),
        LongTime::Past => row.cpu_past(),
        LongTime::Children => row.cpu_children(),
        LongTime::Exec => row.exec_cpu(),
    }
}
