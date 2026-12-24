//! How a call waits, and how others wake whoever waits.
//!
//! Nothing in this module sleeps. A call that cannot go on puts its thread on a list with [`wait_in`], and answers with the wake
//! word of the thread as it was at that moment. The part beside the program has JavaScript put the program aside until that word
//! moves, and makes the call again. Whoever changes what others may wait for calls [`wake_waiters`] while the same lock is still
//! taken. So a change comes either before the call has looked, or after the thread is on the list, and no wake is lost.
//!
//! To be woken promises nothing: somebody else may have been faster, or it was for another reason. So a call that is made again
//! looks at everything anew. It stays on its list when something else woke it, and then it is woken once in vain.
use crate::calls::Caller;
use crate::held::{Step, hold};
use abi::layout::{feature, kernel, store};
use abi::{Reply, Seen, Stop};
use ground::Cut;
use ground::ids::{FileId, Slot, WatchId};
use ground::lock::{Locked, bit_of};
use ground::tables::files::{WaitList, mask_words};

// Waiting

/// The call goes on when somebody wakes this list. Until it is over its thread keeps the open file, because another one may close
/// the descriptor meanwhile. A call with a time limit asks [`Step::is_late`] first.
#[inline(always)]
pub fn wait_in(locked: Locked, me: Caller, file: FileId, list: &WaitList) -> Stop {
    hold(locked, me, file);
    Stop::NotYet(wait_on(locked, me.slot, list))
}
/// Puts a thread on a list, and answers its wake word as it is now. Whoever wakes it from here on changes that.
#[inline(always)]
pub fn wait_on(locked: Locked, slot: Slot, list: &WaitList) -> Seen {
    let word = list.waiting.at(slot.index() / u32::BITS);
    locked.set(word, word.get() | bit_of(slot));
    seen_by(slot)
}
/// For what moves the wake word of the thread itself and needs no list: a signal, the end of a child, or only the clock.
#[inline(always)]
pub fn wait_alone(slot: Slot) -> Stop {
    Stop::NotYet(seen_by(slot))
}
#[inline(always)]
fn seen_by(slot: Slot) -> Seen {
    Seen(slot.row().wake().load() as u32)
}

/// Waits until its time is over. Only a signal ends it before that.
#[unsafe(no_mangle)]
pub extern "C" fn pause(caller: u32, how: u32) -> Reply {
    let me = Caller::of(caller);
    me.reply(if Step(how).is_late() {
        Ok(0)
    } else {
        Err(wait_alone(me.slot))
    })
}

// Waking

// A watch writes down three words, and only once in a change, because it is ready from then on. Each `epoll` may have somebody in
// every word of its own list.
const _: () = assert!(
    store::UNDO_PAIRS >= 3 * feature::MAX_WATCHES + feature::MAX_EPOLLS * kernel::MASK_WORDS
);

/// Something has changed for whoever is on this list. They are woken when the lock is given back, and are on it no more. The
/// watches of `epoll` stay on it.
pub fn wake_waiters(me: Locked, list: &WaitList) {
    for part in 0..mask_words() {
        let word = list.waiting.at(part);
        let mut waiting = word.get();
        if waiting == 0 {
            continue;
        }
        me.set(word, 0);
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
fn make_ready(me: Locked, watch: WatchId) {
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
