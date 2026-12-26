//! The load averages, in the numbers of Linux's `kernel/sched/loadavg.c`. That one looks every five seconds how many programs want a
//! processor. Here nobody has to wake for that: whoever reads the averages first brings them up to now, from how long all programs
//! have run since somebody did.
use super::text::TICKS_PER_SECOND;
use ground::lock::Locked;
use ground::tables::global;
use ground::word::Word;

const PERIOD: u64 = 5 * TICKS_PER_SECOND;
const MS_PER_TICK: u64 = 10;
/// So many bits of an average are behind the point.
const BITS: u32 = 11;
const ONE: u64 = 1 << BITS;
/// What a period leaves of an average: 1 / e^(5 / 60) of that of a minute, and so on.
mod left {
    pub const ONE: u64 = 1884;
    pub const FIVE: u64 = 2014;
    pub const FIFTEEN: u64 = 2037;
}

/// Counts all whole periods until now. `up` is in ticks, and `ran` in milliseconds.
#[inline(never)]
pub fn count(me: Locked, up: u64, ran: u64) {
    let at = global::load_at().get() as u64;
    let since = up.saturating_sub(at);
    let periods = since / PERIOD;
    if periods == 0 {
        return;
    }
    let counted = periods * PERIOD;
    // Both begin again at 0 after 49 days, which all Workers have together sooner than that.
    let more = u64::from((ran as u32).wrapping_sub(global::load_ran().get()));
    // The time that is left over has its share of what ran, and counts for the next period.
    let rest = more * (since - counted) / since;
    let active = ((more - rest) << BITS)
        .checked_div(counted * MS_PER_TICK)
        .unwrap_or(0);
    let go_on = |average: &'static Word<u32>, left: u64| {
        let load = next(average.get() as u64, power(left, periods), active);
        me.set(average, load as u32);
    };
    go_on(global::load_one(), left::ONE);
    go_on(global::load_five(), left::FIVE);
    go_on(global::load_fifteen(), left::FIFTEEN);
    me.set(global::load_at(), (at + counted) as u32);
    me.set(global::load_ran(), (ran - rest) as u32);
}
/// `calc_load` of Linux. `left` is what is left of the old load.
#[inline(always)]
fn next(load: u64, left: u64, active: u64) -> u64 {
    let sum = load * left + active * (ONE - left);
    // It rounds up on the way up, so that it can come to the full load.
    let up = if active >= load { ONE - 1 } else { 0 };
    (sum + up) >> BITS
}
/// `left` to the power of `times`.
#[inline(always)]
fn power(left: u64, times: u64) -> u64 {
    let (mut all, mut factor, mut more) = (ONE, left, times);
    while more > 0 {
        if more & 1 != 0 {
            all = rounded(all * factor);
        }
        factor = rounded(factor * factor);
        more >>= 1;
    }
    all
}
#[inline(always)]
fn rounded(product: u64) -> u64 {
    (product + ONE / 2) >> BITS
}
/// An average in hundredths, as Linux rounds it.
#[inline(always)]
pub fn hundredths(average: &Word<u32>) -> u64 {
    const HUNDRED: u64 = 100;
    let load = average.get() as u64 + ONE / (2 * HUNDRED);
    (load * HUNDRED) >> BITS
}
