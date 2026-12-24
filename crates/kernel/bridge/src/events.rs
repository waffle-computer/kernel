//! `eventfd`, `timerfd`, `signalfd`, `sigtimedwait` and `pidfd_open`.
use crate::program::Span;
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::waits::{Handled, Tried, Tries};
use crate::{Here, host, once_free, or_negative};
use abi::layout::{Errno, FileKind, record, step, wire};
use abi::{Numbered, Reply};

mod kernel {
    use abi::{Answer, Reply};
    // SAFETY: the kernel's module offers functions with these types. They take numbers, and cut an offset to the stage.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn make(caller: u32, kind: i32, about: u32, flags: i32) -> Answer;
        pub safe fn set_timer(caller: u32, fd: i32, flags: i32, first: f64, period: f64) -> Answer;
        pub safe fn look_at_timer(caller: u32, fd: i32) -> Answer;
        pub safe fn read_signals(caller: u32, fd: i32, signals: u32, flags: i32) -> Answer;
        pub safe fn take_signal(caller: u32, signals: u32, how: u32) -> Reply;
        pub safe fn take_long(caller: u32, offset: u32) -> u64;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "runtime_proc.eventfd"]
        pub safe fn eventfd(count: u32, flags: i32) -> i32;
        #[link_name = "runtime_proc.timerfd_create"]
        pub safe fn timerfd_create(clock: i32, flags: i32) -> i32;
        #[link_name = "runtime_proc.timerfd_settime"]
        pub safe fn timerfd_settime(fd: i32, flags: i32, next: u32, old: u32) -> i32;
        #[link_name = "runtime_proc.timerfd_gettime"]
        pub safe fn timerfd_gettime(fd: i32, out: u32) -> i32;
        #[link_name = "runtime_proc.signalfd"]
        pub safe fn signalfd(fd: i32, mask: u32, flags: i32) -> i32;
        #[link_name = "runtime_proc.sigtimedwait"]
        pub safe fn sigtimedwait(set: u32, signal: u32, info: u32, time: u32) -> i32;
        #[link_name = "runtime_proc.pidfd_open"]
        pub safe fn pidfd_open(pid: i32, flags: i32) -> i32;
    }
}

/// A new descriptor of this kind. What `about` says is in `objects.rs` of the kernel.
#[inline(always)]
pub fn make(call: Call, kind: FileKind, about: u32, flags: i32, slow: impl Fn() -> i32) -> Done {
    let made =
        turns(0).and_then(|()| once_free(|| kernel::make(caller(), kind.number(), about, flags)));
    match made {
        Some(made) => finish(call, 0, or_negative(made)),
        None => elsewhere(call, 0, 0, slow),
    }
}
#[unsafe(export_name = "runtime_proc.eventfd")]
pub extern "C" fn eventfd(count: u32, flags: i32) -> Done {
    let slow = || slow::eventfd(count, flags);
    make(Call::Eventfd, FileKind::Event, count, flags, slow)
}
#[unsafe(export_name = "runtime_proc.pidfd_open")]
pub extern "C" fn pidfd_open(pid: i32, flags: i32) -> Done {
    let slow = || slow::pidfd_open(pid, flags);
    make(Call::PidfdOpen, FileKind::Process, pid as u32, flags, slow)
}

// `timerfd`

const NS_PER_MS: f64 = 1e6;
const NS_PER_SECOND: f64 = 1e9;
const MS_PER_SECOND: f64 = 1e3;
/// `struct timespec`: seconds in 64 bits, nanoseconds in 32, and nothing in the rest. A timer has two: its period, and when its
/// time comes first.
const TIME_BYTES: u32 = record::TIMER_BYTES / 2;

/// A length of time in milliseconds, or -1 when it is none.
#[inline(always)]
fn milliseconds(time: Span) -> f64 {
    const NONE: f64 = -1.0;
    let seconds = time.long::<0>() as i64;
    let ns = time.word::<8>() as i32;
    if seconds < 0 || ns < 0 || ns as f64 >= NS_PER_SECOND {
        return NONE;
    }
    seconds as f64 * MS_PER_SECOND + ns as f64 / NS_PER_MS
}
#[inline(always)]
fn put_milliseconds(out: Span, ms: f64) {
    // A number below 0 becomes 0 here, and one that is too large the largest.
    let seconds = (ms / MS_PER_SECOND) as u64;
    let rest = ms - seconds as f64 * MS_PER_SECOND;
    let ns = (rest * NS_PER_MS + 0.5) as u64;
    let is_whole = ns == NS_PER_SECOND as u64;
    out.put_long::<0>(seconds + is_whole as u64);
    out.put_long::<8>(if is_whole { 0 } else { ns });
}
/// What the kernel has left on the stage: how long until the time of a timer comes, and its period.
#[inline(never)]
fn tell_timer(mut out: Span) {
    let period = out.split_off(TIME_BYTES);
    put_milliseconds(out, f64::from_bits(kernel::take_long(caller(), 0)));
    put_milliseconds(period, f64::from_bits(kernel::take_long(caller(), 8)));
}

#[unsafe(export_name = "runtime_proc.timerfd_create")]
pub extern "C" fn timerfd_create(clock: i32, flags: i32) -> Done {
    let slow = || slow::timerfd_create(clock, flags);
    let call = Call::TimerfdCreate;
    make(call, FileKind::Timer, clock as u32, flags, slow)
}
#[unsafe(export_name = "runtime_proc.timerfd_settime")]
pub extern "C" fn timerfd_settime(fd: i32, flags: i32, next: u32, old: u32) -> Done {
    match set_timer(fd, flags, next, old) {
        Some(set) => finish(Call::TimerfdSettime, 0, or_negative(set)),
        None => elsewhere(Call::TimerfdSettime, 0, 0, || {
            slow::timerfd_settime(fd, flags, next, old)
        }),
    }
}
/// `old` is where the program wants what was set before, or 0.
#[inline(always)]
fn set_timer(fd: i32, flags: i32, next: u32, old: u32) -> Here<u32> {
    turns(0)?;
    let mut first = Span::of(next, record::TIMER_BYTES)?.unless_at_zero()?;
    let period = milliseconds(first.split_off(TIME_BYTES));
    let first = milliseconds(first);
    let old = Span::of(old, record::TIMER_BYTES)?.unless_at_zero();
    let set = once_free(|| kernel::set_timer(caller(), fd, flags, first, period))?;
    if let Some(old) = old.filter(|_| set.is_ok()) {
        tell_timer(old);
    }
    Some(set)
}
#[unsafe(export_name = "runtime_proc.timerfd_gettime")]
pub extern "C" fn timerfd_gettime(fd: i32, out: u32) -> Done {
    match look_at_timer(fd, out) {
        Some(looked) => finish(Call::TimerfdGettime, 0, or_negative(looked)),
        None => elsewhere(Call::TimerfdGettime, 0, 0, || {
            slow::timerfd_gettime(fd, out)
        }),
    }
}
#[inline(always)]
fn look_at_timer(fd: i32, out: u32) -> Here<u32> {
    turns(0)?;
    let out = Span::of(out, record::TIMER_BYTES)?.unless_at_zero()?;
    let looked = once_free(|| kernel::look_at_timer(caller(), fd))?;
    if looked.is_ok() {
        tell_timer(out);
    }
    Some(looked)
}

// Signals

const MASK_BYTES: u32 = wire::MASK_BYTES as u32;

/// The set of a program, which starts at bit 0 with signal 1. The kernel has signals 1 to 31, each at the bit of its number. No
/// program can wait for others.
#[inline(always)]
fn signals_at(set: u32) -> Option<u32> {
    let set = Span::of(set, MASK_BYTES)?.unless_at_zero()?;
    Some((set.long::<0>() as u32) << 1)
}
#[unsafe(export_name = "runtime_proc.signalfd")]
pub extern "C" fn signalfd(fd: i32, mask: u32, flags: i32) -> Done {
    match make_or_change(fd, mask, flags) {
        Some(made) => finish(Call::Signalfd, 0, or_negative(made)),
        None => elsewhere(Call::Signalfd, 0, 0, || slow::signalfd(fd, mask, flags)),
    }
}
#[inline(always)]
fn make_or_change(fd: i32, mask: u32, flags: i32) -> Here<u32> {
    const NEW: i32 = -1;
    turns(0)?;
    let signals = signals_at(mask)?;
    if fd == NEW {
        let kind = FileKind::Signal.number();
        return once_free(|| kernel::make(caller(), kind, signals, flags));
    }
    let changed = once_free(|| kernel::read_signals(caller(), fd, signals, flags))?;
    Some(changed.map(|_| fd as u32))
}

#[unsafe(export_name = "runtime_proc.sigtimedwait")]
pub extern "C" fn sigtimedwait(set: u32, signal: u32, info: u32, time: u32) -> Done {
    match wait_for_signal(set, signal, info, time) {
        Some(waited) => finish(Call::Sigtimedwait, 0, or_negative(waited)),
        None => elsewhere(Call::Sigtimedwait, 0, 0, || {
            slow::sigtimedwait(set, signal, info, time)
        }),
    }
}
/// `info` and `time` are 0 when the program has none.
#[inline(always)]
fn wait_for_signal(set: u32, signal: u32, info: u32, time: u32) -> Here<u32> {
    turns(0)?;
    let signals = signals_at(set)?;
    let out = Span::of(signal, size_of::<u32>() as u32)?.unless_at_zero()?;
    let info = Span::of(info, record::SIGINFO_BYTES)?.unless_at_zero();
    let time = Span::of(time, TIME_BYTES)?.unless_at_zero();
    let time = time.map_or(f64::INFINITY, milliseconds);
    if time < 0.0 {
        return Some(Err(Errno::EINVAL.into()));
    }
    let taken = wait_up_to(time, |how| kernel::take_signal(caller(), signals, how))?;
    let taken = match taken {
        Ok(0) => return Some(Err(Errno::EAGAIN.into())),
        Ok(taken) => taken,
        Err(failure) => return Some(Err(failure)),
    };
    out.put_word::<0>(taken);
    if let Some(info) = info {
        // Three words say who sent it, and nothing is in the other three.
        info.put_long::<0>(kernel::take_long(caller(), 0));
        info.put_long::<8>(kernel::take_long(caller(), 8) as u32 as u64);
        info.put_long::<16>(0);
    }
    Some(Ok(0))
}

/// Makes a call that answers 0 when it has found nothing, and that waits so many milliseconds for something. A call that finds
/// something at once, or that doesn't wait, never asks what time it is. That takes as long as the rest of it.
#[inline(always)]
pub fn wait_up_to(time: f64, mut make: impl FnMut(u32) -> Reply) -> Here<u32> {
    let mut may_wait = time == f64::INFINITY;
    let mut tries = Tries::new(Handled::Ends);
    if !may_wait {
        tries = tries.saying(step::LATE);
    }
    loop {
        let found = match tries.after(make(tries.how())) {
            Tried::Done(found) => found,
            Tried::Again => continue,
            Tried::Failed(failure) => return Some(Err(failure)),
            Tried::NotHere => return None,
        };
        if found > 0 || may_wait || time <= 0.0 {
            return Some(Ok(found));
        }
        may_wait = true;
        tries = Tries::new(Handled::Ends).until(host::now() + time);
    }
}
