//! `eventfd`: a number that programs add to and take away.
use crate::calls::{Caller, changed};
use crate::held::{Step, hold, opened};
use crate::waits::{end_wait, wait_if_it_may, wake_for};
use abi::layout::{Errno, FileKind, object_flag};
use abi::questions::Ready;
use abi::{Refusal, Stop};
use ground::free::Fresh;
use ground::ids::{EventId, FileId};
use ground::lock::{self, Locked, Outside, Quiet};
use ground::packed::Packed;
use ground::tables::events::Event;

/// It is a number of 64 bits.
const BYTES: u32 = 8;
/// The number never gets there: one more than it can be.
const FULL: u64 = u64::MAX;

// What `poll` asks

#[inline(always)]
pub fn can_read(event: &Event) -> bool {
    event.count() > 0
}
/// There is room for one more at least.
#[inline(always)]
pub fn can_write(event: &Event) -> bool {
    event.count() < FULL - 1
}

/// A new one that begins with this number.
#[inline(always)]
pub fn make(me: Locked, count: u32, flags: i32) -> Result<EventId, Errno> {
    let free = EventId::first(EventId::MOST).find_map(|event| Fresh::of(me.quiet(), event));
    let new = free.ok_or(Errno::ENFILE)?;
    new.clear(me.quiet());
    me.fill(new.field(Event::low), count);
    me.fill(
        new.field(Event::is_semaphore),
        flags & object_flag::SEMAPHORE != 0,
    );
    me.set(new.id().row().is_used(), true);
    Ok(new.id())
}

/// The number onto the stage, or 1 of it when it is a semaphore. It is taken away, and the call waits while it is 0.
#[inline(never)]
pub fn read(
    outside: &mut Outside,
    caller: u32,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Packed<Result<u32, Stop>> {
    let me = Caller::of(caller);
    let answer = lock::with(outside, me.worker, |locked| {
        let file = opened(me, fd, step)?;
        let event = event_of(locked.quiet(), file)?;
        if bytes < BYTES {
            return Err(Errno::EINVAL.into());
        }
        let count = event.count();
        if count == 0 {
            let seen = wait_if_it_may(locked, me, file, event.read_wait())?;
            return Err(Stop::NotYet(seen));
        }
        let taken = if event.is_semaphore().get() { 1 } else { count };
        me.area().staged(0).put_long(0, taken);
        put(locked, event, count - taken);
        wake_for(locked, event.write_wait(), Ready::WRITE);
        Ok(BYTES)
    });
    Packed::new(answer)
}
/// Adds the first number on the stage. The call waits while there is no room for all of it, and comes again when it has more.
#[inline(never)]
pub fn write(
    outside: &mut Outside,
    caller: u32,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Packed<Result<u32, Stop>> {
    let me = Caller::of(caller);
    let answer = lock::with(outside, me.worker, |locked| {
        let file = opened(me, fd, step)?;
        let event = event_of(locked.quiet(), file)?;
        // As on Linux, each piece is a write of its own and has one number.
        if bytes < BYTES || !step.has_number() {
            return Err(Errno::EINVAL.into());
        }
        let more = me.area().staged(0).long(0);
        if more == FULL {
            return Err(Errno::EINVAL.into());
        }
        let count = event.count();
        if more >= FULL - count {
            let seen = wait_if_it_may(locked, me, file, event.write_wait())?;
            return Err(Stop::NotYet(seen));
        }
        if bytes > BYTES {
            hold(locked, me, file);
        }
        put(locked, event, count + more);
        // Only a successful write ends this number's wait. A competing writer may have taken its room.
        end_wait(locked, me.slot);
        // As on Linux, a 0 is news as well for those who watch it.
        if count + more > 0 {
            wake_for(locked, event.read_wait(), Ready::READ);
        }
        Ok(BYTES)
    });
    Packed::new(answer)
}
/// The file may be another one than before the lock was taken.
#[inline(always)]
fn event_of(quiet: Quiet, file: FileId) -> Result<&'static Event, Refusal> {
    let row = file.row();
    if row.kind().is(FileKind::Event) {
        Ok(row.event().get().row())
    } else {
        Err(changed(quiet, row))
    }
}
#[inline(always)]
fn put(me: Locked, event: &Event, count: u64) {
    me.set(event.high(), (count >> u32::BITS) as u32);
    me.set(event.low(), count as u32);
}
