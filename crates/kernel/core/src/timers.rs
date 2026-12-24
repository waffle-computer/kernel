//! `timerfd`. Nobody watches the clock for a timer. Whoever comes by counts how often its time has come since
//! the last look, and whoever waits looks again when it is due.
use crate::calls::{Caller, begin};
use crate::held::{Step, opened};
use crate::ready::{Now, Unsaid, is_ready_at};
use crate::waits::{look_again_at, wait_if_it_may, wake_waiters};
use abi::layout::{Clock, Errno, FileKind, TimerClockName, timer_flag};
use abi::times::{Milliseconds, Moment};
use abi::{Answer, Numbered, Refusal, Stop};
use ground::free::Fresh;
use ground::host;
use ground::ids::TimerId;
use ground::lock::{self, Locked, Outside};
use ground::packed::Packed;
use ground::tables::events::Timer;

/// How often its time has come is a number of 64 bits.
const COUNT_BYTES: u32 = 8;

/// A new one on this clock, which is off.
#[inline(always)]
pub fn make(me: Locked, clock: Clock) -> Result<TimerId, Errno> {
    let free = TimerId::first(TimerId::MOST).find_map(|timer| Fresh::of(me.quiet(), timer));
    let new = free.ok_or(Errno::ENFILE)?;
    new.clear(me.quiet());
    me.fill(new.field(Timer::clock), clock.number());
    me.set(new.id().row().is_used(), true);
    Ok(new.id())
}
/// The clock that a program has named. All but the first run together, because no computer sleeps here.
#[inline(always)]
pub fn clock_of(name: i32) -> Result<Clock, Errno> {
    match Clock::from_number(name) {
        Some(clock @ (Clock::Realtime | Clock::Monotonic)) => return Ok(clock),
        // Nobody can wait for processor time.
        Some(Clock::ProcessCpu | Clock::ThreadCpu) => return Err(Errno::EINVAL),
        None => {}
    }
    match TimerClockName::from_number(name).ok_or(Errno::EINVAL)? {
        TimerClockName::Boottime => Ok(Clock::Monotonic),
        // They would wake a computer that sleeps, and nobody here may do that.
        TimerClockName::RealtimeAlarm | TimerClockName::BoottimeAlarm => Err(Errno::EPERM),
    }
}

// Setting it

/// Both lengths of time are in milliseconds, or below 0 when they are none. `first` is how long until its time comes, or that
/// moment itself, and 0 turns it off. What it was set to before is on the stage then.
#[unsafe(no_mangle)]
pub extern "C" fn set_timer(caller: u32, fd: i32, flags: i32, first: f64, period: f64) -> Answer {
    const KNOWN: i32 = timer_flag::ABSTIME | timer_flag::CANCEL_ON_SET;
    let (me, mut outside) = begin(caller);
    let now = host::moment(&outside);
    lock::with(&mut outside, me.worker, |locked| {
        let timer = timer_of(me, fd)?;
        if flags & !KNOWN != 0 || first < 0.0 || period < 0.0 {
            return Err(Errno::EINVAL.into());
        }
        tell(locked, me, timer, now);
        let due = if flags & timer_flag::ABSTIME != 0 {
            Moment(first)
        } else {
            now.after(Milliseconds(first))
        };
        locked.set(timer.due(), (first > 0.0).then_some(due));
        locked.set(timer.period(), Milliseconds(period));
        locked.set(timer.ticks(), 0);
        // Whoever sleeps until the old moment has to look at the new one.
        wake_waiters(locked, timer.wait());
        Ok::<_, Refusal>(())
    })
    .into()
}
/// Puts on the stage what it is set to.
#[unsafe(no_mangle)]
pub extern "C" fn look_at_timer(caller: u32, fd: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    let now = host::moment(&outside);
    lock::with(&mut outside, me.worker, |locked| {
        tell(locked, me, timer_of(me, fd)?, now);
        Ok::<_, Refusal>(())
    })
    .into()
}
#[inline(always)]
fn timer_of(me: Caller, fd: i32) -> Result<&'static Timer, Errno> {
    let row = me.descriptor(fd).ok_or(Errno::EBADF)?.file().row();
    if row.kind().is(FileKind::Timer) {
        Ok(row.timer().get().row())
    } else {
        Err(Errno::EINVAL)
    }
}
/// Two lengths of time as `f64`: until its time comes, and its period. The first is 0 when it is off, and only then.
#[inline(always)]
fn tell(locked: Locked, me: Caller, timer: &Timer, now: Moment) {
    const LEAST: Milliseconds = Milliseconds(1e-6);
    catch_up(locked, timer, now);
    let left = match timer.due().get() {
        None => Milliseconds(0.0),
        Some(due) if due <= now.after(LEAST) => LEAST,
        Some(due) => due.since(now),
    };
    let Milliseconds(period) = timer.period().get();
    let stage = me.area().staged(0);
    stage.put_long(0, left.0.to_bits());
    stage.put_long(8, period.to_bits());
}

// Reading it

/// How often the timer's time has come since the last `read`, onto the stage. It waits for the first time.
#[inline(never)]
pub fn read(
    outside: &mut Outside,
    caller: u32,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Packed<Result<u32, Stop>> {
    let me = Caller::of(caller);
    let now = host::moment(outside);
    let answer = lock::with(outside, me.worker, |locked| {
        let file = opened(me, fd, step)?;
        let row = file.row();
        if !row.kind().is(FileKind::Timer) || !row.flags().get().may_read() {
            return Err(Refusal::NotHere.into());
        }
        if bytes < COUNT_BYTES {
            return Err(Errno::EINVAL.into());
        }
        let timer = row.timer().get().row();
        catch_up(locked, timer, now);
        let ticks = timer.ticks().get();
        if ticks <= 0 {
            let seen = wait_if_it_may(locked, me, file, timer.wait())?;
            return Err(look_again_at(me, seen, timer.due().get()));
        }
        me.area().staged(0).put_long(0, ticks as u64);
        locked.set(timer.ticks(), 0);
        Ok(COUNT_BYTES)
    });
    Packed::new(answer)
}
/// Whether there is something to read. When there isn't, whoever asks hears when the next time comes.
#[inline(always)]
pub fn is_due(me: Locked, timer: &Timer, now: Now) -> Result<bool, Unsaid> {
    // One that is off or was due already is the same at any time.
    if timer.due().get().is_some() {
        catch_up(me, timer, now.moment()?);
    }
    let is_due = timer.ticks().get() > 0;
    if !is_due {
        is_ready_at(me, timer.due().get());
    }
    Ok(is_due)
}
/// Counts the times that have come. The first who comes by does it, and tells the others.
#[inline(always)]
fn catch_up(me: Locked, timer: &Timer, now: Moment) {
    let Some(due) = timer.due().get().filter(|due| *due <= now) else {
        return;
    };
    let Milliseconds(period) = timer.period().get();
    // This one, and after it one for each whole period until now.
    let (times, next) = if period > 0.0 {
        let times = 1 + (now.since(due).0 / period) as i64;
        let all = Milliseconds(times as f64 * period);
        (times, Some(due.after(all)))
    } else {
        (1, None)
    };
    me.set(timer.due(), next);
    me.set(
        timer.ticks(),
        timer.ticks().get().wrapping_add(times as i32),
    );
    wake_waiters(me, timer.wait());
}
