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
    if let Some(steps) = steps_after(steps_of(row, which), time) {
        let all = row.long_times();
        me.set(all, with_steps(all.get(), which, steps));
    }
}
/// How long a thread has run. Nobody takes the lock for this: only the Worker where the thread runs says so, and not after it has
/// handed the process over. Whoever has the lock may change a byte beside this one, so this changes no other.
#[inline(always)]
pub fn count_time(row: &Process, time: u64) {
    const OWN: LongTime = LongTime::Cpu;
    word_of(row, OWN).without_lock().put(time as u32);
    let Some(steps) = steps_after(steps_of(row, OWN), time) else {
        return;
    };
    let all = row.long_times();
    loop {
        let before = all.load();
        let after = with_steps(before, OWN, steps);
        if all.without_lock().replace(before, after) {
            return;
        }
    }
}
/// What the byte says of a time when it said `before` until now, or nothing when that is still right.
#[inline(always)]
fn steps_after(before: u32, time: u64) -> Option<u32> {
    if (least_of(before)..least_of(before + 1) + MARGIN).contains(&time) {
        return None;
    }
    Some((time.saturating_sub(MARGIN) / STEP).min(MOST_STEPS) as u32)
}
#[inline(always)]
fn with_steps(all: u32, which: LongTime, steps: u32) -> u32 {
    all & !(BYTE << shift_of(which)) | steps << shift_of(which)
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
