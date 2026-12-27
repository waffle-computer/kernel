//! `getitimer` and `setitimer`: the alarm of a process.
use crate::program::{Span, take_long};
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::{Here, host, once_free, or_negative};
use abi::layout::Errno;

mod kernel {
    use abi::Answer;
    use abi::times::Milliseconds;
    // SAFETY: the kernel's module offers a function with this type. It takes numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn exchange_alarm(
            caller: u32,
            changes: i32,
            left: Milliseconds,
            every: Milliseconds,
        ) -> Answer;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "runtime_proc.itimer_get"]
        pub safe fn itimer_get(which: i32, out: u32) -> i32;
        #[link_name = "runtime_proc.itimer_set"]
        pub safe fn itimer_set(which: i32, next: u32, old: u32) -> i32;
    }
}

/// `struct itimerval`: after how long the alarm rings again, and how long it takes until it rings. Each is a `struct timeval`, seconds
/// and microseconds of 64 bits.
const BYTES: u32 = 32;
const MS_PER_SECOND: f64 = 1e3;
const US_PER_MS: f64 = 1e3;
const US_PER_SECOND: u64 = 1_000_000;
/// Linux limits timers to a signed count of nanoseconds.
const LONGEST_US: u64 = i64::MAX as u64 / 1000;

#[derive(Clone, Copy)]
struct Setting {
    left: f64,
    every: f64,
}
impl Setting {
    const NONE: Setting = Setting {
        left: 0.0,
        every: 0.0,
    };
    /// Nothing when one of the two is no time.
    #[inline(always)]
    fn of(record: Span) -> Option<Setting> {
        Some(Setting {
            every: milliseconds(record.long::<0>(), record.long::<8>())?,
            left: milliseconds(record.long::<16>(), record.long::<24>())?,
        })
    }
    #[inline(always)]
    fn tell(self, out: Span) {
        let (seconds, rest) = timeval(self.every);
        out.put_long::<0>(seconds);
        out.put_long::<8>(rest);
        let (seconds, rest) = timeval(self.left);
        out.put_long::<16>(seconds);
        out.put_long::<24>(rest);
    }
}
/// Nothing for a time before 0, or with a whole second or more in its microseconds.
#[inline(always)]
fn milliseconds(seconds: u64, rest: u64) -> Option<f64> {
    let is_time = seconds as i64 >= 0 && rest < US_PER_SECOND;
    is_time.then(|| seconds as f64 * MS_PER_SECOND + rest as f64 / US_PER_MS)
}
#[inline(always)]
fn timeval(milliseconds: f64) -> (u64, u64) {
    // Round before splitting so a fraction that rounds up to a second carries into the seconds.
    let micros = ((milliseconds * US_PER_MS + 0.5) as u64).min(LONGEST_US);
    (micros / US_PER_SECOND, micros % US_PER_SECOND)
}
/// The other clocks of `setitimer` count how long the program runs, which nobody does yet.
#[inline(always)]
fn look_at(which: i32) -> Result<(), Errno> {
    const REAL: i32 = 0;
    const VIRTUAL: i32 = 1;
    const PROF: i32 = 2;
    match which {
        REAL => Ok(()),
        VIRTUAL | PROF => Err(Errno::ENOTSUP),
        _ => Err(Errno::EINVAL),
    }
}

/// What is set, and what becomes of it when there is a `next`.
#[inline(always)]
fn exchange(next: Option<Setting>) -> Here<Setting> {
    use abi::times::Milliseconds;
    let Setting { left, every } = next.unwrap_or(Setting::NONE);
    let changes = i32::from(next.is_some());
    let done = once_free(|| {
        kernel::exchange_alarm(caller(), changes, Milliseconds(left), Milliseconds(every))
    })?;
    Some(done.map(|_| Setting {
        left: f64::from_bits(take_long(0)),
        every: f64::from_bits(take_long(size_of::<f64>() as u32)),
    }))
}
#[unsafe(export_name = "runtime_proc.itimer_get")]
pub extern "C" fn itimer_get(which: i32, out: u32) -> Done {
    turns(0);
    let told = match look_at(which).and_then(|()| Span::of(out, BYTES).ok_or(Errno::EFAULT)) {
        Ok(out) => exchange(None).map(|now| now.map(|now| now.tell(out))),
        Err(errno) => Some(Err(errno.into())),
    };
    end(Call::Alarm, told, || slow::itimer_get(which, out))
}
/// `next` is 0 for none, which stops the alarm as on Linux, and `old` when the program doesn't ask.
#[unsafe(export_name = "runtime_proc.itimer_set")]
pub extern "C" fn itimer_set(which: i32, next: u32, old: u32) -> Done {
    turns(0);
    let told = match asked(which, next, old) {
        Ok((next, old)) => set(next, old),
        Err(errno) => Some(Err(errno.into())),
    };
    end(Call::SetAlarm, told, || slow::itimer_set(which, next, old))
}
#[inline(always)]
fn asked(which: i32, next: u32, old: u32) -> Result<(Setting, Option<Span>), Errno> {
    look_at(which)?;
    let next = Span::of(next, BYTES).ok_or(Errno::EFAULT)?;
    let old = Span::of(old, BYTES).ok_or(Errno::EFAULT)?;
    let next = match next.unless_at_zero() {
        Some(next) => Setting::of(next).ok_or(Errno::EINVAL)?,
        None => Setting::NONE,
    };
    Ok((next, old.unless_at_zero()))
}
#[inline(always)]
fn set(next: Setting, old: Option<Span>) -> Here<()> {
    let was = match exchange(Some(next))? {
        Ok(was) => was,
        Err(failure) => return Some(Err(failure)),
    };
    // This thread sees to the alarm from now on, and its Worker has to know when to wake it.
    host::alarm_is_set();
    if let Some(old) = old {
        was.tell(old);
    }
    Some(Ok(()))
}
#[inline(always)]
fn end(call: Call, told: Here<()>, slow: impl FnOnce() -> i32) -> Done {
    match told {
        Some(told) => finish(call, 0, or_negative(told.map(|()| 0))),
        None => elsewhere(call, 0, 0, slow),
    }
}
