//! `epoll`: what each one watches, and which of that has something to tell. And `timerfd`.
use crate::abi::layout::{epoll, epoll_bit, feature, link, timer, watch};
use crate::abi::times::Milliseconds;
use crate::ids::{EpollId, TimerId, WatchId};
use crate::rows::{Field, row, row_at};
use crate::tables::files::WaitList;
use crate::word::{OrNever, OrZero, Word};

const WORD: u32 = 4;

row! {
    Epoll at epoll, epoll::WORDS, aligned 4 {
        /// The watches that have something to tell, the oldest first.
        first_ready: Word<OrZero<WatchId>> = FIRST_READY;
        last_ready: Word<OrZero<WatchId>> = LAST_READY;
        /// Who waits until one of them has.
        wait: WaitList = WAIT;
    }
}
row! {
    /// An open file that an `epoll` watches.
    Watch at watch, watch::WORDS, aligned 4 {
        epoll: Word<OrZero<EpollId>> = EPOLL;
        events: Word<Events> = EVENTS;
        /// Its neighbours among those that have something to tell, see `WatchId::neighbours`.
        ready_after: Word<OrZero<WatchId>> = NEXT_READY;
        ready_before: Word<OrZero<WatchId>> = PREVIOUS_READY;
        is_ready: Word<bool> = IS_READY;
        /// The lists of the file that it is on, such as those of who waits to read and to write.
        links: [Link; feature::LINKS as usize] = LINKS;
    }
}
/// The place of a watch on a [`WaitList`].
#[repr(C)]
pub struct Link {
    /// Where the list names its first watch, counted in words from the start of the memory.
    list: Word<u32>,
    after: Word<OrZero<WatchId>>,
    before: Word<OrZero<WatchId>>,
}
const _: () = assert!(size_of::<Link>() == link::WORDS as usize);
const _: () = assert!(link::HEAD == 0 && link::NEXT == WORD && link::PREVIOUS == 2 * WORD);
// SAFETY: words, without anything between them.
unsafe impl Field for Link {}

impl EpollId {
    #[inline(always)]
    pub fn row(self) -> &'static Epoll {
        // SAFETY: every memory has `MAX_EPOLLS` rows there, and the number of an epoll is below that.
        unsafe { row_at(feature::EPOLL_BASE as u32 * WORD, self.index()) }
    }
}
impl WatchId {
    #[inline(always)]
    pub fn row(self) -> &'static Watch {
        // SAFETY: every memory has `MAX_WATCHES` rows there, and the number of a watch is below that.
        unsafe { row_at(feature::WATCH_BASE as u32 * WORD, self.index()) }
    }
    /// The next watch on a list that this one is on.
    #[inline(always)]
    pub fn after_on(self, list: &WaitList) -> Option<WatchId> {
        let [first, second] = self.row().links();
        let link = if first.list.is(list.watch.place() / WORD) {
            first
        } else {
            second
        };
        link.after.get()
    }
}

/// What a watch wants to hear of, and how.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct Events(i32);
crate::abi::stored_as! { Events: i32, Events, |events: Events| events.0; }
impl Events {
    /// Bits that say how to tell, not what.
    const WAYS: i32 = epoll_bit::ET | epoll_bit::ONESHOT | epoll_bit::EXCLUSIVE;
    /// It wants to hear of something. After its one shot it doesn't, until it is set again.
    #[inline(always)]
    pub fn is_any(self) -> bool {
        self.0 & !Events::WAYS != 0
    }
}

row! {
    /// A timer that a program reads. Nobody watches the clock for it: whoever waits for it looks again when it is due.
    Timer at timer, timer::WORDS, aligned 8 {
        /// When its time comes next.
        due: Word<OrNever> = DUE;
        /// How long after that the one after it comes, or no time at all when there is none.
        period: Word<Milliseconds> = PERIOD;
        /// How often its time has come since somebody has read it.
        ticks: Word<i32> = TICKS;
        wait: WaitList = WAIT;
    }
}
const _: () = assert!(feature::TIMER_BASE % 2 == 0);
impl TimerId {
    #[inline(always)]
    pub fn row(self) -> &'static Timer {
        // SAFETY: every memory has `MAX_TIMERS` rows there, aligned as checked above, and the number of a timer is below that.
        unsafe { row_at(feature::TIMER_BASE as u32 * WORD, self.index()) }
    }
}
