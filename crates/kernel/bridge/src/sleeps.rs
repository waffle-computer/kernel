//! `clock_nanosleep`.
use crate::program::{Span, bad_address};
use crate::turns::{Call, Done, caller, finish, turns};
use crate::waits::{Handled, Tries, deadline};
use crate::{host, or_negative};
use abi::layout::{Clock, Errno, wire};
use abi::times::Moment;
use abi::{Failure, Numbered};

mod kernel {
    use abi::Reply;
    // SAFETY: the kernel's module offers a function with this type. It takes numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn pause(caller: u32, how: u32) -> Reply;
    }
}

const MS_PER_SECOND: f64 = 1e3;
const NS_PER_MS: f64 = 1e6;
const NS_PER_SECOND: u32 = 1_000_000_000;
/// Linux counts nanoseconds in 63 bits, so nobody hears of more than that, about 292 years. More would be a negative number of
/// seconds.
const LONGEST_REST_MS: f64 = 9_223_372_036_000.0;
/// `struct timespec`: seconds in 64 bits, and nanoseconds in 32.
pub const TIMESPEC_BYTES: u32 = 16;

#[unsafe(export_name = "runtime_proc.clock_nanosleep")]
pub extern "C" fn clock_nanosleep(clock: i32, flags: i32, time: u32, left: u32) -> Done {
    let slept = sleep(clock, flags, time, left);
    finish(Call::Sleep, 0, or_negative(slept))
}
/// Until a time of the clock, or for so long. `left` is where the rest goes when a signal ends it, or 0.
#[inline(always)]
fn sleep(clock: i32, flags: i32, time: u32, left: u32) -> Result<u32, Failure> {
    turns(0);
    let clock = match Clock::from_number(clock) {
        Some(clock @ (Clock::Realtime | Clock::Monotonic)) => clock,
        Some(_) => return Err(Errno::ENOTSUP.into()),
        None => return Err(Errno::EINVAL.into()),
    };
    if flags & !wire::TIMER_ABSTIME != 0 {
        return Err(Errno::EINVAL.into());
    }
    let is_absolute = flags != 0;
    let (Some(time), Some(left)) = (
        Span::of(time, TIMESPEC_BYTES),
        Span::of(left, TIMESPEC_BYTES),
    ) else {
        return bad_address();
    };
    let Some(time) = milliseconds(time) else {
        return Err(Errno::EINVAL.into());
    };
    if time == 0.0 {
        return Ok(0);
    }
    let until = if is_absolute {
        moment_of(clock, time)
    } else {
        host::told() + time
    };
    // Only the wait needs the allowance. An interrupted sleep reports the original time left.
    let tries = Tries::new(Handled::Ends).until(deadline(until, time));
    let slept = tries.until_over(|how| kernel::pause(caller(), how));
    let is_cut = slept.is_err_and(|failure| failure.is(Errno::EINTR));
    if let Some(left) = left.unless_at_zero().filter(|_| is_cut && !is_absolute) {
        tell(left, (until - host::told()).min(LONGEST_REST_MS));
    }
    slept
}
/// When the clock says so many milliseconds, on the clock of all time limits.
#[inline(never)]
pub fn moment_of(clock: Clock, time: f64) -> f64 {
    if matches!(clock, Clock::Realtime) {
        host::of_wall(time)
    } else {
        host::of_shared(Moment(time))
    }
}
/// Nothing for a time that is none: before 0, or with a whole second or more in its nanoseconds.
#[inline(always)]
pub fn milliseconds(time: Span) -> Option<f64> {
    let seconds = time.long::<0>() as i64;
    let rest = time.word::<8>();
    (seconds >= 0 && rest < NS_PER_SECOND)
        .then(|| seconds as f64 * MS_PER_SECOND + f64::from(rest) / NS_PER_MS)
}
/// Whole seconds, and the nanoseconds that are left. The second one is rounded, because a time that was counted from the clock is
/// seldom exact.
#[inline(always)]
pub fn seconds_and_rest(milliseconds: f64) -> (u64, u32) {
    // A number below 0 becomes 0 here, and one that is too large the largest.
    let seconds = (milliseconds / MS_PER_SECOND) as u64;
    let rest = milliseconds - seconds as f64 * MS_PER_SECOND;
    let ns = (rest * NS_PER_MS + 0.5) as u32;
    if ns == NS_PER_SECOND {
        return (seconds + 1, 0);
    }
    (seconds, ns)
}
#[inline(always)]
fn tell(out: Span, milliseconds: f64) {
    let (seconds, ns) = seconds_and_rest(milliseconds);
    out.put_long::<0>(seconds);
    out.put_word::<8>(ns);
}
