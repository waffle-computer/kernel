//! `eventfd`, `timerfd`, `signalfd` and `pidfd_open`.
use crate::program::{Span, bad_address};
use crate::sleeps::{TIMESPEC_BYTES, milliseconds};
use crate::turns::{Call, Done, caller, finish, turns};
use crate::{once_free, or_negative};
use abi::layout::{FileKind, record, wire};
use abi::{Failure, Numbered};

mod kernel {
    use abi::Answer;
    // SAFETY: the kernel's module offers functions with these types. They take numbers, and cut an offset to the stage.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn make(caller: u32, kind: i32, about: u32, flags: i32) -> Answer;
        pub safe fn set_timer(caller: u32, fd: i32, flags: i32, first: f64, period: f64) -> Answer;
        pub safe fn look_at_timer(caller: u32, fd: i32) -> Answer;
        pub safe fn read_signals(caller: u32, fd: i32, signals: u32, flags: i32) -> Answer;
        pub safe fn take_long(caller: u32, offset: u32) -> u64;
    }
}

/// A new descriptor of this kind. What `about` says is in `objects.rs` of the kernel.
#[inline(always)]
pub fn make(call: Call, kind: FileKind, about: u32, flags: i32) -> Done {
    turns(0);
    let made = once_free(|| kernel::make(caller(), kind.number(), about, flags));
    finish(call, 0, or_negative(made))
}
#[unsafe(export_name = "runtime_proc.eventfd")]
pub extern "C" fn eventfd(count: u32, flags: i32) -> Done {
    make(Call::Eventfd, FileKind::Event, count, flags)
}
#[unsafe(export_name = "runtime_proc.pidfd_open")]
pub extern "C" fn pidfd_open(pid: i32, flags: i32) -> Done {
    make(Call::PidfdOpen, FileKind::Process, pid as u32, flags)
}

// `timerfd`

const NS_PER_MS: f64 = 1e6;
const NS_PER_SECOND: f64 = 1e9;
const MS_PER_SECOND: f64 = 1e3;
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
    let period = out.split_off(TIMESPEC_BYTES);
    put_milliseconds(out, f64::from_bits(kernel::take_long(caller(), 0)));
    put_milliseconds(period, f64::from_bits(kernel::take_long(caller(), 8)));
}

#[unsafe(export_name = "runtime_proc.timerfd_create")]
pub extern "C" fn timerfd_create(clock: i32, flags: i32) -> Done {
    make(Call::TimerfdCreate, FileKind::Timer, clock as u32, flags)
}
#[unsafe(export_name = "runtime_proc.timerfd_settime")]
pub extern "C" fn timerfd_settime(fd: i32, flags: i32, next: u32, old: u32) -> Done {
    let set = set_timer(fd, flags, next, old);
    finish(Call::TimerfdSettime, 0, or_negative(set))
}
/// `next` has two times: the period, and when its time comes first. `old` is where the program wants what was set before, or 0.
#[inline(always)]
fn set_timer(fd: i32, flags: i32, next: u32, old: u32) -> Result<u32, Failure> {
    /// The kernel looks at its other arguments first.
    const NO_TIME: f64 = -1.0;
    turns(0);
    let Some(mut first) = Span::of(next, record::TIMER_BYTES).and_then(Span::unless_at_zero) else {
        return bad_address();
    };
    let period = milliseconds(first.split_off(TIMESPEC_BYTES)).unwrap_or(NO_TIME);
    let first = milliseconds(first).unwrap_or(NO_TIME);
    let Some(old) = Span::of(old, record::TIMER_BYTES) else {
        return bad_address();
    };
    let set = once_free(|| kernel::set_timer(caller(), fd, flags, first, period))?;
    if let Some(old) = old.unless_at_zero() {
        tell_timer(old);
    }
    Ok(set)
}
#[unsafe(export_name = "runtime_proc.timerfd_gettime")]
pub extern "C" fn timerfd_gettime(fd: i32, out: u32) -> Done {
    finish(Call::TimerfdGettime, 0, or_negative(look_at_timer(fd, out)))
}
#[inline(always)]
fn look_at_timer(fd: i32, out: u32) -> Result<u32, Failure> {
    turns(0);
    let looked = once_free(|| kernel::look_at_timer(caller(), fd))?;
    let Some(out) = Span::of(out, record::TIMER_BYTES).and_then(Span::unless_at_zero) else {
        return bad_address();
    };
    tell_timer(out);
    Ok(looked)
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
    finish(
        Call::Signalfd,
        0,
        or_negative(make_or_change(fd, mask, flags)),
    )
}
#[inline(always)]
fn make_or_change(fd: i32, mask: u32, flags: i32) -> Result<u32, Failure> {
    const NEW: i32 = -1;
    turns(0);
    let Some(signals) = signals_at(mask) else {
        return bad_address();
    };
    if fd == NEW {
        let kind = FileKind::Signal.number();
        return once_free(|| kernel::make(caller(), kind, signals, flags));
    }
    once_free(|| kernel::read_signals(caller(), fd, signals, flags))?;
    Ok(fd as u32)
}
