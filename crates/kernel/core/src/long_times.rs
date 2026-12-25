//! How long programs have run, in hundredths of a millisecond. A word of 32 bits begins again at 0 after 12 hours, so a byte beside
//! it says how long it is at least. `long-times.ts` has the same for TypeScript, and says why no lock is needed to read them.
use abi::Numbered;
use abi::layout::{LongTime, long_time};
use ground::lock::Locked;
use ground::tables::processes::Process;
use ground::word::Word;

const BYTE: u32 = 0xff;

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
