//! `timerfd`. Nobody watches the clock for a timer. Whoever waits for it looks again when it is due, and the first who comes by then
//! tells the others. How often its time has come is counted when somebody reads it.
use crate::calls::{Caller, begin, changed};
use crate::clock::{self, Look};
use crate::held::{Step, opened};
use crate::ready::{Now, Unsaid, is_ready_at};
use crate::waits::{look_again, look_again_at, wait_if_it_may, wake_for};
use abi::layout::{Clock, Errno, FileKind, TimerClockName, timer_flag};
use abi::questions::Ready;
use abi::times::{Milliseconds, Moment};
use abi::{Answer, Numbered, Refusal, Stop};
use ground::free::Fresh;
use ground::host;
use ground::ids::TimerId;
use ground::lock::{self, Locked, Outside};
use ground::packed::Packed;
use ground::tables::events::{Ticks, Timer};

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
    let (me, outside) = begin(caller);
    // As on Linux, before anybody looks for the timer.
    if flags & !KNOWN != 0 || first < 0.0 || period < 0.0 {
        return Refusal::from(Errno::EINVAL).into();
    }
    let is_moment = flags & timer_flag::ABSTIME != 0;
    // Only whoever has the lock can look which clock the timer has, and nobody can ask for a time then.
    let on_wall = if is_moment {
        host::of_wall(&outside, first)
    } else {
        Moment(first)
    };
    with_moment(outside, me, fd, |locked, timer, now| {
        tell(locked, me, timer, now);
        let is_on_wall = is_moment && timer.names(Clock::Realtime);
        timer.follow_wall(locked, is_on_wall);
        let due = if !is_moment {
            // Programs measure it from what they have read.
            now.told.after(Milliseconds(first))
        } else if is_on_wall {
            on_wall
        } else {
            Moment(first)
        };
        locked.set(timer.due(), (first > 0.0).then_some(due));
        locked.set(timer.period(), Milliseconds(period));
        locked.set(timer.ticks(), Ticks::NONE);
        look_again(locked, timer.wait());
        Ok(())
    })
    .into()
}
/// Puts on the stage what it is set to.
#[unsafe(no_mangle)]
pub extern "C" fn look_at_timer(caller: u32, fd: i32) -> Answer {
    let (me, outside) = begin(caller);
    with_moment(outside, me, fd, |locked, timer, now| {
        tell(locked, me, timer, now);
        Ok(())
    })
    .into()
}
/// Nobody can read the clock while they have the lock. So another Worker may count a time after this one has read it, and more
/// than a whole period would be left then. If the timer is set to another moment now than before the look at the clock, this
/// looks once more.
#[inline(always)]
fn with_moment(
    mut outside: Outside,
    me: Caller,
    fd: i32,
    work: impl Fn(Locked, &Timer, Look) -> Result<(), Errno>,
) -> Result<(), Refusal> {
    loop {
        let due = timer_of(me, fd)?.due().get();
        let now = clock::look(&outside);
        let is_done = lock::with(&mut outside, me.worker, |locked| {
            let timer = timer_of(me, fd)?;
            if timer.due().get() != due {
                return Ok(false);
            }
            work(locked, timer, now)?;
            Ok::<_, Refusal>(true)
        })?;
        if is_done {
            return Ok(());
        }
    }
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
fn tell(locked: Locked, me: Caller, timer: &Timer, now: Look) {
    const LEAST: Milliseconds = Milliseconds(1e-6);
    let now = time_of(timer, now);
    let (_, next) = count_up(locked, timer, now, Asks::Look);
    let left = match next {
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
    let now = clock::look(outside);
    let answer = lock::with(outside, me.worker, |locked| {
        let file = opened(me, fd, step)?;
        let row = file.row();
        if !row.kind().is(FileKind::Timer) {
            return Err(changed(locked.quiet(), row).into());
        }
        if !row.flags().get().may_read() {
            return Err(Errno::EBADF.into());
        }
        if bytes < COUNT_BYTES {
            return Err(Errno::EINVAL.into());
        }
        let timer = row.timer().get().row();
        let (count, _) = count_up(locked, timer, time_of(timer, now), Asks::Read);
        if count == 0 {
            let seen = wait_if_it_may(locked, me, file, timer.wait())?;
            return Err(look_again_at(me, seen, timer.due().get()));
        }
        me.area().staged(0).put_long(0, count);
        Ok(COUNT_BYTES)
    });
    Packed::new(answer)
}
/// Whether there is something to read. The first who sees that its time has come tells the others. As on Linux, they hear nothing of
/// the times after it, until somebody has read the timer or asked what it is set to.
#[inline(always)]
pub fn is_due(me: Locked, timer: &Timer, now: Now) -> Result<bool, Unsaid> {
    let ticks = timer.ticks().get();
    if ticks.is_told() {
        return Ok(true);
    }
    let due = timer.due().get();
    if let Some(due) = due
        && due <= time_of(timer, now.look()?)
    {
        me.set(timer.ticks(), ticks.told());
        wake_for(me, timer.wait(), Ready::READ);
        return Ok(true);
    }
    // Also when there is something to read, because some want to hear only of what comes next.
    is_ready_at(me, due);
    Ok(ticks.count() > 0)
}
/// What time it is for what the timer is set to. That can be a moment of the wall clock, which is not put off or brought forward by what
/// other Workers have told.
#[inline(always)]
fn time_of(timer: &Timer, now: Look) -> Moment {
    if timer.follows_wall() {
        now.own
    } else {
        now.told
    }
}
/// Who counts how often a timer's time has come.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Asks {
    /// A `read` takes them all.
    Read,
    /// Whoever looks at the timer leaves them for the next `read`.
    Look,
}
/// Counts the times that have come by now, and answers how many nobody has read yet and when the next one comes. Whoever waits hears
/// of that one again.
#[inline(always)]
fn count_up(me: Locked, timer: &Timer, now: Moment, asks: Asks) -> (u64, Option<Moment>) {
    let ticks = timer.ticks().get();
    let before = ticks.count();
    let due = timer.due().get();
    // The clock of whoever has told the others may be a little ahead of this one.
    let is_known = ticks.is_told() && before == 0;
    let (times, next) = match due.filter(|&due| due <= now || is_known) {
        Some(due) => times_since(due, timer.period().get(), now),
        None => (0, due),
    };
    let count = before + times;
    let (left, new_due) = match (asks, Ticks::of(count)) {
        (Asks::Read, _) => (Ticks::NONE, next),
        (Asks::Look, Some(all)) => (all, next),
        // There is no room for so many. They stay behind `due`, and whoever waits may hear of the next one too early.
        (Asks::Look, None) => (ticks.untold(), due),
    };
    if new_due != due {
        me.set(timer.due(), new_due);
    }
    if left != ticks {
        me.set(timer.ticks(), left);
    }
    if ticks.is_told() && new_due.is_some() {
        look_again(me, timer.wait());
    } else if !ticks.is_told() && times > 0 {
        wake_for(me, timer.wait(), Ready::READ);
    }
    (count, next)
}
/// This time, and one more for each whole period until now. And when the next one comes.
#[inline(always)]
fn times_since(
    due: Moment,
    Milliseconds(period): Milliseconds,
    now: Moment,
) -> (u64, Option<Moment>) {
    if period <= 0.0 {
        return (1, None);
    }
    let times = 1 + (now.since(due).0 / period) as u64;
    let next = due.after(Milliseconds(times as f64 * period));
    (times, Some(next))
}
