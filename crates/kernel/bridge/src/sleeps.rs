//! `clock_nanosleep`.
use crate::program::{Span, bad_address};
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::waits::{Handled, Tries};
use crate::{Here, host, or_negative};
use abi::Numbered;
use abi::layout::{Clock, Errno, wire};
use abi::times::Moment;

mod kernel {
    use abi::Reply;
    // SAFETY: the kernel's module offers a function with this type. It takes numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn pause(caller: u32, how: u32) -> Reply;
    }
}
/// The import as it was. It has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for this type. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "runtime_proc.clock_nanosleep"]
        pub safe fn clock_nanosleep(clock: i32, flags: i32, time: u32, left: u32) -> i32;
    }
}

const MS_PER_SECOND: f64 = 1e3;
/// The program reads milliseconds since 1970. At today's origin a double steps by 1/4096 ms.
/// Allow for rounding at both ends of a sleep, without another trip to the host clock.
const CLOCK_ROUNDING_MS: f64 = 1.0 / 2048.0;
const NS_PER_MS: f64 = 1e6;
const NS_PER_SECOND: u32 = 1_000_000_000;
/// Linux counts nanoseconds in 63 bits, so nobody hears of more than that, about 292 years. More would be a negative number of
/// seconds.
const LONGEST_REST_MS: f64 = 9_223_372_036_000.0;
/// `struct timespec`: seconds in 64 bits, and nanoseconds in 32.
pub const TIMESPEC_BYTES: u32 = 16;

#[unsafe(export_name = "runtime_proc.clock_nanosleep")]
pub extern "C" fn clock_nanosleep(clock: i32, flags: i32, time: u32, left: u32) -> Done {
    match sleep(clock, flags, time, left) {
        Some(slept) => finish(Call::Sleep, 0, or_negative(slept)),
        None => elsewhere(Call::Sleep, 0, 0, || {
            slow::clock_nanosleep(clock, flags, time, left)
        }),
    }
}
/// Until a time of the clock, or for so long. `left` is where the rest goes when a signal ends it, or 0.
#[inline(always)]
fn sleep(clock: i32, flags: i32, time: u32, left: u32) -> Here<u32> {
    turns(0);
    let clock = match Clock::from_number(clock) {
        Some(clock @ (Clock::Realtime | Clock::Monotonic)) => clock,
        Some(_) => return Some(Err(Errno::ENOTSUP.into())),
        None => return Some(Err(Errno::EINVAL.into())),
    };
    if flags & !wire::TIMER_ABSTIME != 0 {
        return Some(Err(Errno::EINVAL.into()));
    }
    let is_absolute = flags != 0;
    let (Some(time), Some(left)) = (
        Span::of(time, TIMESPEC_BYTES),
        Span::of(left, TIMESPEC_BYTES),
    ) else {
        return bad_address();
    };
    let Some(time) = milliseconds(time) else {
        return Some(Err(Errno::EINVAL.into()));
    };
    if time == 0.0 {
        return Some(Ok(0));
    }
    let until = if is_absolute {
        moment_of(clock, time)
    } else {
        host::now() + time
    };
    // Only the wait needs the allowance. An interrupted sleep reports the original time left.
    let tries = Tries::new(Handled::Ends).until(until + CLOCK_ROUNDING_MS);
    let slept = tries.until_over(|how| kernel::pause(caller(), how))?;
    let is_cut = slept.is_err_and(|failure| failure.is(Errno::EINTR));
    if let Some(left) = left.unless_at_zero().filter(|_| is_cut && !is_absolute) {
        tell(left, (until - host::now()).min(LONGEST_REST_MS));
    }
    Some(slept)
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
#[inline(always)]
fn tell(out: Span, milliseconds: f64) {
    // Both conversions cut a number below 0 to 0.
    let seconds = (milliseconds / MS_PER_SECOND) as u64;
    let rest = milliseconds - seconds as f64 * MS_PER_SECOND;
    out.put_long::<0>(seconds);
    out.put_word::<8>((rest * NS_PER_MS) as u32);
}
