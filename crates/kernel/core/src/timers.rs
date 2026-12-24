//! `timerfd`: the `read` of one. Nobody watches the clock for a timer. Whoever comes by counts how often its time has come since
//! the last look, and whoever waits looks again when it is due.
use crate::calls::Caller;
use crate::held::{Step, opened};
use crate::ready::{Now, Unsaid, is_ready_at};
use crate::waits::{look_again_at, wait_if_it_may, wake_waiters};
use abi::layout::{Errno, FileKind};
use abi::times::{Milliseconds, Moment};
use abi::{Refusal, Stop};
use ground::host;
use ground::lock::{self, Locked, Outside};
use ground::packed::Packed;
use ground::tables::events::Timer;

/// How often its time has come is a number of 64 bits.
const COUNT_BYTES: u32 = 8;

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
    let read = lock::with(outside, me.worker, |locked| {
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
    Packed::new(read)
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
