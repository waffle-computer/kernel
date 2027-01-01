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
use crate::disk::pages_over;
use crate::held::{Step, hold};
use crate::terminals;
use abi::layout::{Errno, FileKind, feature, kernel, store};
use abi::questions::Ready;
use abi::times::{Handled, Limit, Milliseconds, Moment};
use abi::{Reply, Seen, Stop};
use ground::Cut;
use ground::free::Neighbours;
use ground::ids::{FileId, Owner, Slot, WatchId};
use ground::lock::{Locked, bit_of};
use ground::tables::events::Epoll;
use ground::tables::files::{WaitList, WaitSite, words_in_use};

// Waiting

/// The call goes on when somebody wakes this list. Until it is over its thread keeps the open file, because another one may close
/// the descriptor meanwhile. A call with a time limit asks [`Step::is_late`] first.
#[inline(always)]
pub fn wait_in(locked: Locked, me: Caller, file: FileId, list: &WaitList) -> Seen {
    hold(locked, me, file);
    wait_on(locked, me.slot, list)
}
/// An unrelated wake cannot make a late O_NONBLOCK count. For sockets and event, timer and signal
/// descriptors, even a wake from the file leaves the original blocking operation in effect. Each
/// number written to an eventfd starts a new operation. A bit left by poll alone is never enough.
#[inline(always)]
pub fn may_wait(me: Caller, file: FileId, list: &WaitList) -> bool {
    if !file.row().flags().get().is_nonblocking() {
        return true;
    }
    if !me.thread.wait_list().get().waits_on(list) {
        return false;
    }
    is_on(list, me.slot)
        || matches!(
            file.row().kind().get(),
            Some(FileKind::Event | FileKind::Timer | FileKind::Signal | FileKind::Socket)
        )
}

#[inline(always)]
pub fn wait_if_it_may(
    locked: Locked,
    me: Caller,
    file: FileId,
    list: &WaitList,
) -> Result<Seen, Errno> {
    if !may_wait(me, file, list) {
        return Err(Errno::EAGAIN);
    }
    // The page returns BLOCK or a partial count. It never resumes this call and cannot wait for the lock to clear it.
    if me.worker != Owner::PAGE {
        locked.set(me.thread.wait_list(), WaitSite::of(list));
    }
    Ok(wait_in(locked, me, file, list))
}

/// A handler, stop or exit ends the current wait just as returning from the call does.
#[inline(always)]
pub fn end_call(locked: Locked, slot: Slot) {
    end_wait(locked, slot);
    terminals::end_call(locked, slot);
}
/// Forget the blocking decision without releasing the open file between parts of a call.
#[inline(always)]
pub fn end_wait(locked: Locked, slot: Slot) {
    let list = slot.row().wait_list();
    let site = list.get();
    if site == WaitSite::NONE {
        return;
    }
    if let Some(socket) = site.connecting() {
        locked.add(socket.row().connectors(), -1);
    }
    locked.set(list, WaitSite::NONE);
    pages_over(slot, site);
}
#[inline(always)]
fn is_on(list: &WaitList, slot: Slot) -> bool {
    list.waiting.at(slot.index() / u32::BITS).get() & bit_of(slot) != 0
}
/// The call has got something, so its next wait is a new one.
#[inline(always)]
pub fn wait_no_more(locked: Locked, slot: Slot, list: &WaitList) {
    if is_on(list, slot) {
        let word = list.waiting.at(slot.index() / u32::BITS);
        locked.set_hot(word, word.get() & !bit_of(slot));
    }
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

// A listener can wake a poll on every connection in one change. Beyond this point only
// clear masks needed by may_wait. Each slot has at most one such site. epoll waiters
// have their own allowance above and their lists are always cleared.
const CLEAR_THROUGH: i32 = MOST_BESIDE_WAKES - crate::sockets::LISTENER_CHANGE - kernel::MOST_PROCS;
const _: () = assert!(CLEAR_THROUGH > 0);

/// Wake everybody on release. A poll bit left behind is harmless, just like a bit on a second
/// list of that poll. Its next ordinary wake or reuse of the row clears it.
pub fn wake_waiters(me: Locked, list: &WaitList) {
    wake_for(me, list, FOR_ALL);
}
/// The same when it is known what the file is ready for now. As on Linux, a watch that didn't ask for that hears nothing, or an
/// `epoll` around its own would take it for news.
pub fn wake_for(me: Locked, list: &WaitList, news: Ready) {
    wake_also(me, list, news, Told::NOBODY);
}
/// The same for one of many lists that hear of one change. Answers which `epoll`s have heard of it by then.
#[inline(always)]
pub fn wake_also(me: Locked, list: &WaitList, news: Ready, told: Told) -> Told {
    notify::<true>(me, list);
    match list.watch.get() {
        Some(first) => tell_watches::<true>(me, list, first, news, told),
        None => told,
    }
}
/// What every watch hears of that is still to hear of anything.
const FOR_ALL: Ready = Ready::ERROR;
/// The same for those alone who watch it with an `epoll`.
#[inline(always)]
pub fn tell_watchers(me: Locked, list: &WaitList) {
    if let Some(first) = list.watch.get() {
        tell_watches::<true>(me, list, first, FOR_ALL, Told::NOBODY);
    }
}
/// Nothing is new, but the moment until which somebody sleeps is another one now. So whoever waits here, or for an `epoll` that
/// watches this, wakes up and looks at it.
pub fn look_again(me: Locked, list: &WaitList) {
    wake_threads(me, list);
    if let Some(first) = list.watch.get() {
        tell_watches::<false>(me, list, first, FOR_ALL, Told::NOBODY);
    }
}
#[inline(always)]
fn wake_threads(me: Locked, list: &WaitList) {
    notify::<false>(me, list);
}
#[inline(always)]
fn notify<const MAY_LEAVE_POLL: bool>(me: Locked, list: &WaitList) {
    for part in 0..words_in_use(me) {
        let word = list.waiting.at(part);
        let mut waiting = word.get();
        if waiting == 0 {
            continue;
        }
        let mut clear = !MAY_LEAVE_POLL || me.written() < CLEAR_THROUGH as u32;
        while waiting != 0 {
            let slot = Slot::at(part * u32::BITS + waiting.trailing_zeros());
            clear = clear || slot.row().wait_list().get().waits_on(list);
            me.wake(slot);
            waiting &= waiting - 1;
        }
        if clear {
            me.set_hot(word, 0);
        }
    }
}
/// The `epoll`s that one wake has told so far, a bit for each. Many ways can lead up to the same one, and once is enough.
#[derive(Clone, Copy)]
pub struct Told(u64);
impl Told {
    pub const NOBODY: Told = Told(0);
}
#[inline(never)]
fn tell_watches<const IS_NEW: bool>(
    me: Locked,
    list: &WaitList,
    first: WatchId,
    news: Ready,
    mut told: Told,
) -> Told {
    let mut next = Some(first);
    for _ in 0..WatchId::MOST {
        let Some(watch) = next else {
            break;
        };
        told = tell_watch::<IS_NEW>(me, watch, news, told);
        next = watch.after_on(list);
    }
    told
}
/// A watch may have something to tell, so its `epoll` looks at it, and whoever waits for that goes on. An `epoll` can watch another
/// one, but not in a circle.
#[inline(always)]
pub fn make_ready(me: Locked, watch: WatchId) {
    tell_watch::<true>(me, watch, FOR_ALL, Told::NOBODY);
}
/// Nobody waits in an `epoll` that had something to tell before. But others that watch it may want to hear of each change. When
/// nothing `IS_NEW`, this only wakes whoever waits.
#[inline(always)]
fn tell_watch<const IS_NEW: bool>(me: Locked, watch: WatchId, news: Ready, told: Told) -> Told {
    let row = watch.row();
    let Some(epoll) = row.epoll().get().filter(|_| row.events().get().hears(news)) else {
        return told;
    };
    let list = epoll.row().wait();
    let neighbours = watch.neighbours(me.quiet()).filter(|_| IS_NEW);
    if let Some(neighbours) = neighbours {
        put_last(me, watch, epoll.row(), neighbours);
    }
    if neighbours.is_some() || !IS_NEW {
        wake_threads(me, list);
    }
    match list.watch.get() {
        Some(first) if told.0 & epoll.bit() == 0 => {
            // For others an `epoll` with something to tell is a file with something to read.
            tell_watches::<IS_NEW>(me, list, first, Ready::READ, Told(told.0 | epoll.bit()))
        }
        _ => told,
    }
}
#[inline(always)]
fn put_last(me: Locked, watch: WatchId, epoll: &Epoll, neighbours: Neighbours) {
    let last = epoll.last_ready().get();
    let place = last.map_or(epoll.first_ready(), |last| last.row().ready_after());
    me.fill(neighbours.before, last);
    me.fill(neighbours.after, None);
    me.set(watch.row().is_ready(), true);
    me.set(place, Some(watch));
    me.set(epoll.last_ready(), Some(watch));
}
