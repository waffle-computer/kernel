//! How a call waits, and how others wake whoever waits.
//!
//! Nothing in this module sleeps. A call that cannot go on puts its thread on a list with [`wait_in`], which tells the wake word of
//! the thread as it was at that moment. The call answers with that, as [`Stop::NotYet`], or with [`look_again_at`] or
//! [`give_up_after`] when a time counts too that the program has not said. The part beside the program has JavaScript put the program
//! aside until the word moves, and makes the call again. Whoever changes what others may wait for calls [`wake_waiters`] while the
//! same lock is still taken. So a change comes either before the call has looked, or after the thread is on the list, and no wake
//! is lost.
//!
//! To be woken promises nothing: somebody else may have been faster, or it was for another reason. So a call that is made again
//! looks at everything anew. It stays on its list when something else woke it, and then it is woken once in vain.
use crate::calls::Caller;
use crate::held::{Step, hold};
use abi::layout::{Errno, feature, kernel, store};
use abi::times::{Handled, Limit, Milliseconds, Moment};
use abi::{Reply, Seen, Stop};
use ground::Cut;
use ground::ids::{FileId, Slot, WatchId};
use ground::lock::{Locked, bit_of};
use ground::tables::files::{WaitList, mask_words};

// Waiting

/// The call goes on when somebody wakes this list. Until it is over its thread keeps the open file, because another one may close
/// the descriptor meanwhile. A call with a time limit asks [`Step::is_late`] first.
#[inline(always)]
pub fn wait_in(locked: Locked, me: Caller, file: FileId, list: &WaitList) -> Seen {
    hold(locked, me, file);
    wait_on(locked, me.slot, list)
}
/// The same for a file that may be open with `O_NONBLOCK`. Then the call doesn't wait.
#[inline(always)]
pub fn wait_if_it_may(
    locked: Locked,
    me: Caller,
    file: FileId,
    list: &WaitList,
) -> Result<Seen, Errno> {
    if file.row().flags().get().is_nonblocking() {
        return Err(Errno::EAGAIN);
    }
    Ok(wait_in(locked, me, file, list))
}
/// Puts a thread on a list, and answers its wake word as it is now. Whoever wakes it from here on changes that.
#[inline(always)]
pub fn wait_on(locked: Locked, slot: Slot, list: &WaitList) -> Seen {
    let word = list.waiting.at(slot.index() / u32::BITS);
    locked.set_hot(word, word.get() | bit_of(slot));
    wait_alone(slot)
}
/// For what moves the wake word of the thread itself and needs no list: a signal, the end of a child, or only the clock.
#[inline(always)]
pub fn wait_alone(slot: Slot) -> Seen {
    #[expect(
        clippy::disallowed_methods,
        reason = "whoever comes here is on a list already, or needs none"
    )]
    Seen::at_the_start_of_a_wait(slot.row().wake().load() as u32)
}

/// Waits until its time is over. Only a signal ends it before that.
#[unsafe(no_mangle)]
pub extern "C" fn pause(caller: u32, how: u32) -> Reply {
    if Step(how).is_late() {
        Ok(0)
    } else {
        Err(Stop::NotYet(wait_alone(Caller::of(caller).slot)))
    }
    .into()
}

// Times that only the tables know

/// A call that waits like this looks again at this moment, if nobody has woken it before. For a time that is in the tables, such as
/// the next one of a timer: nobody wakes anybody when that comes.
///
/// It isn't the time of the call, so the next try hears nothing of it and looks at the clock itself. Every wait says it anew. So
/// whoever changes such a time, or sets the clock that it is on, only has to wake the list.
#[inline(always)]
pub fn look_again_at(me: Caller, seen: Seen, moment: Option<Moment>) -> Stop {
    let Some(moment) = moment else {
        return Stop::NotYet(seen);
    };
    me.area().look_at().put(moment);
    Stop::LookAt(seen)
}
/// A call that waits like this gives up when its limit is over: the next try after that [is late](Step::is_late). The limit begins
/// with the call's first wait. Every wait says it, and what a later one says changes nothing.
#[inline(always)]
#[allow(
    dead_code,
    reason = "sockets and terminals have limits, and both are still in TypeScript"
)]
pub fn give_up_after(me: Caller, seen: Seen, limit: Option<Limit>) -> Stop {
    let Some(limit) = limit else {
        return Stop::NotYet(seen);
    };
    me.area().limit().put(limit.time);
    match limit.handled {
        Handled::Ends => Stop::LimitedOnce(seen),
        Handled::Restarts | Handled::GoesOn => Stop::Limited(seen),
    }
}
/// What comes with the answer `LOOK_AT`.
#[unsafe(no_mangle)]
pub extern "C" fn look_at(caller: u32) -> Moment {
    Caller::of(caller).area().look_at().get()
}
/// What comes with the answers `LIMITED` and `LIMITED_ONCE`.
#[unsafe(no_mangle)]
pub extern "C" fn limit(caller: u32) -> Milliseconds {
    Caller::of(caller).area().limit().get()
}

// Waking

/// The words that all the wakes of one change can write down. For each watch that is three, and only once, because it is ready
/// from then on. Each `epoll` may have somebody in every word of its own list.
const MOST_OF_WAKES: i32 = 3 * feature::MAX_WATCHES + feature::MAX_EPOLLS * kernel::MASK_WORDS;
/// Whatever else such a change writes has this much room, with the lists of who waits without an `epoll`.
pub const MOST_BESIDE_WAKES: i32 = store::UNDO_PAIRS - MOST_OF_WAKES;

/// Something has changed for whoever is on this list. They are woken when the lock is given back, and are on it no more. The
/// watches of `epoll` stay on it.
pub fn wake_waiters(me: Locked, list: &WaitList) {
    for part in 0..mask_words() {
        let word = list.waiting.at(part);
        let mut waiting = word.get();
        if waiting == 0 {
            continue;
        }
        me.set_hot(word, 0);
        while waiting != 0 {
            me.wake(Slot::at(part * u32::BITS + waiting.trailing_zeros()));
            waiting &= waiting - 1;
        }
    }
    if let Some(first) = list.watch.get() {
        tell_watches(me, list, first);
    }
}
#[inline(never)]
fn tell_watches(me: Locked, list: &WaitList, first: WatchId) {
    let mut next = Some(first);
    for _ in 0..WatchId::MOST {
        let Some(watch) = next else {
            return;
        };
        make_ready(me, watch);
        next = watch.after_on(list);
    }
}
/// A watch may have something to tell, so its `epoll` looks at it, and whoever waits for that goes on. An `epoll` can watch another
/// one, but not in a circle.
#[inline(always)]
pub fn make_ready(me: Locked, watch: WatchId) {
    let row = watch.row();
    let Some(neighbours) = watch.neighbours(me.quiet()) else {
        return;
    };
    let Some(epoll) = row.epoll().get().filter(|_| row.events().get().is_any()) else {
        return;
    };
    let epoll = epoll.row();
    let last = epoll.last_ready().get();
    let place = last.map_or(epoll.first_ready(), |last| last.row().ready_after());
    me.fill(neighbours.before, last);
    me.fill(neighbours.after, None);
    me.set(row.is_ready(), true);
    me.set(place, Some(watch));
    me.set(epoll.last_ready(), Some(watch));
    wake_waiters(me, epoll.wait());
}
