//! What programs wait for like files: `eventfd`, `timerfd`, `signalfd` and `epoll`. The first word of each row says whether
//! somebody has it.
use crate::abi::Numbered;
use crate::abi::layout::{
    Clock, Life, access, epoll, epoll_bit, event, feature, link, process_file, ready, signal_file,
    timer, watch, wire,
};
use crate::abi::questions::{Ready, Want};
use crate::abi::times::Milliseconds;
use crate::at;
use crate::bytes::Bytes;
use crate::ids::{EpollId, EventId, FileId, ProcessFileId, SignalFileId, TimerId, WatchId};
use crate::lock::Locked;
use crate::rows::{Field, piece, row, row_at};
use crate::tables::files::WaitList;
use crate::tables::processes::{Pid, SignalSet};
use crate::word::{OrNever, OrZero, Word};

const WORD: u32 = 4;

// `epoll`

row! {
    Epoll at epoll, epoll::WORDS, aligned 4 {
        is_used: Word<bool> = STATE;
        /// The watches that have something to tell, the oldest first.
        first_ready: Word<OrZero<WatchId>> = FIRST_READY;
        last_ready: Word<OrZero<WatchId>> = LAST_READY;
        /// The first watch on a file that gets ready without anybody saying so. Whoever asks looks at all of these.
        looked: First = LOOKED;
        /// How many watches it has.
        count: Word<u32> = COUNT;
        /// Who waits until one of them has something to tell.
        wait: WaitList = WAIT;
    }
}
/// The word of a list that names the first watch on it.
pub type First = Word<OrZero<WatchId>>;
row! {
    /// An open file that an `epoll` watches.
    Watch at watch, watch::WORDS, aligned 4 {
        epoll: Word<OrZero<EpollId>> = EPOLL;
        file: Word<FileId> = FILE;
        /// The descriptor that the program has named.
        fd: Word<i32> = FD;
        events: Word<Events> = EVENTS;
        /// What the program wants to hear with an event, in two halves.
        data_low: Word<u32> = DATA_LOW;
        data_high: Word<u32> = DATA_HIGH;
        /// Its neighbours among those that have something to tell, see `WatchId::neighbours`.
        ready_after: Word<OrZero<WatchId>> = NEXT_READY;
        ready_before: Word<OrZero<WatchId>> = PREVIOUS_READY;
        is_ready: Word<bool> = IS_READY;
        /// The lists of the file that it is on, such as those of who waits to read and to write.
        links: [Link; feature::LINKS as usize] = LINKS;
    }
}
/// The place of a watch on a [`WaitList`], or among those of its `epoll` that have to be looked at.
#[repr(C)]
pub struct Link {
    /// Where the list names its first watch, counted in words from the start of the memory. 0 when it is on none.
    list: Word<u32>,
    pub after: Word<OrZero<WatchId>>,
    pub before: Word<OrZero<WatchId>>,
}
const _: () = assert!(size_of::<Link>() == link::WORDS as usize);
const _: () = assert!(link::HEAD == 0 && link::NEXT == WORD && link::PREVIOUS == 2 * WORD);
// SAFETY: words, without anything between them.
unsafe impl Field for Link {}
impl Link {
    /// Which list it is on, for whoever changes that.
    #[inline(always)]
    pub fn list(&self) -> &Word<u32> {
        &self.list
    }
    /// What `list` says for the list with this first word.
    #[inline(always)]
    pub fn name_of(first: &First) -> u32 {
        first.place() / WORD
    }
    #[inline(always)]
    pub fn is_on(&self, first: &First) -> bool {
        self.list.is(Link::name_of(first))
    }
    /// The first word of the list that it is on.
    #[inline(always)]
    pub fn first(&self) -> Option<&'static First> {
        let place = self.list.get();
        if place == 0 {
            return None;
        }
        if place >= at::areas() / WORD {
            crate::broken(crate::Place::WaitListOutsideTables, 0);
        }
        // SAFETY: the word is not at 0, and by the check it is before the areas of the Workers, so in the memory.
        Some(unsafe { row_at(place * WORD, 0) })
    }
}

impl EpollId {
    #[inline(always)]
    pub fn row(self) -> &'static Epoll {
        // SAFETY: every memory has `MAX_EPOLLS` rows there, and the number of an epoll is below that.
        unsafe { row_at(feature::EPOLL_BASE as u32 * WORD, self.index()) }
    }
    /// It has this one to itself in a set of them.
    #[inline(always)]
    pub fn bit(self) -> u64 {
        const { assert!(EpollId::MOST <= u64::BITS) };
        1 << self.index()
    }
}
impl WatchId {
    #[inline(always)]
    pub fn row(self) -> &'static Watch {
        // SAFETY: every memory has `MAX_WATCHES` rows there, and the number of a watch is below that.
        unsafe { row_at(feature::WATCH_BASE as u32 * WORD, self.index()) }
    }
    /// Its place on a list that it is on.
    #[inline(always)]
    pub fn link_on(self, list: &First) -> &'static Link {
        let [first, second] = self.row().links();
        if first.is_on(list) { first } else { second }
    }
    /// The next watch on a list that this one is on.
    #[inline(always)]
    pub fn after_on(self, list: &WaitList) -> Option<WatchId> {
        self.link_on(&list.watch).after.get()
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
    /// Errors and the end of the other side are told in any case.
    const ALWAYS: i32 = ready::ERR | ready::HUP;
    #[inline(always)]
    pub fn from_program(events: i32) -> Events {
        Events(events | Events::ALWAYS)
    }
    /// Of all who wait for the file only one is to hear of it.
    #[inline(always)]
    pub fn is_exclusive(self) -> bool {
        self.0 & epoll_bit::EXCLUSIVE != 0
    }
    /// Whether it asks for nothing that Linux refuses together with that.
    #[inline(always)]
    pub fn may_be_exclusive(self) -> bool {
        const WITH_IT: i32 = ready::IN
            | ready::OUT
            | Events::ALWAYS
            | epoll_bit::WAKEUP
            | epoll_bit::ET
            | epoll_bit::EXCLUSIVE;
        self.0 & !WITH_IT == 0
    }
    /// It wants to hear of something. After its one shot it doesn't, until it is set again.
    #[inline(always)]
    pub fn is_any(self) -> bool {
        self.0 & !Events::WAYS != 0
    }
    /// It hears only of changes.
    #[inline(always)]
    pub fn is_edge(self) -> bool {
        self.0 & epoll_bit::ET != 0
    }
    #[inline(always)]
    pub fn is_once(self) -> bool {
        self.0 & epoll_bit::ONESHOT != 0
    }
    /// What is left after its one shot.
    #[inline(always)]
    pub fn after_shot(self) -> Events {
        Events(self.0 & Events::WAYS)
    }
    /// What its file is asked.
    #[inline(always)]
    pub fn want(self) -> Want {
        let read = if self.0 & ready::IN != 0 {
            access::READ
        } else {
            0
        };
        let write = if self.0 & ready::OUT != 0 {
            access::WRITE
        } else {
            0
        };
        let end = if self.0 & ready::END != 0 {
            wire::WANT_END
        } else {
            0
        };
        Want::from_bits(read | write | end)
    }
    /// What it hears of this.
    #[inline(always)]
    pub fn of(self, ready: Ready) -> Ready {
        ready.within(Ready::from_bits(self.0 | Events::ALWAYS))
    }
    /// Whether it wants to hear when this is so from now on.
    #[inline(always)]
    pub fn hears(self, news: Ready) -> bool {
        self.is_any() && self.of(news).is_any()
    }
}

// `eventfd`

row! {
    /// A number that programs add to and take away.
    Event at event, event::WORDS, aligned 4 {
        is_used: Word<bool> = STATE;
        low: Word<u32> = LOW;
        high: Word<u32> = HIGH;
        /// A `read` takes one, and not everything.
        is_semaphore: Word<bool> = SEMAPHORE;
        read_wait: WaitList = READ_WAIT;
        write_wait: WaitList = WRITE_WAIT;
    }
}
impl EventId {
    #[inline(always)]
    pub fn row(self) -> &'static Event {
        // SAFETY: every memory has `MAX_EVENTS` rows there, and the number of an event is below that.
        unsafe { row_at(feature::EVENT_BASE as u32 * WORD, self.index()) }
    }
}
impl Event {
    /// Both halves of its number.
    #[inline(always)]
    pub fn count(&self) -> u64 {
        (self.high().get() as u64) << u32::BITS | self.low().get() as u64
    }
}

// `timerfd`

row! {
    /// A timer that a program reads. Nobody watches the clock for it: whoever waits for it looks again when it is due.
    Timer at timer, timer::WORDS, aligned 8 {
        is_used: Word<bool> = STATE;
        /// The number of the clock that the program has named, and [`Timer::ON_WALL`].
        clock: Word<i32> = CLOCK;
        /// When its time comes next, or came first since it was counted.
        due: Word<OrNever> = DUE;
        /// How long after that the one after it comes, or no time at all when there is none.
        period: Word<Milliseconds> = PERIOD;
        ticks: Word<Ticks> = TICKS;
        wait: WaitList = WAIT;
    }
}
impl Timer {
    /// It is set to a moment of the wall clock, and not to a length of time or a moment of the other one.
    const ON_WALL: i32 = 1 << 8;
    #[inline(always)]
    pub fn names(&self, clock: Clock) -> bool {
        self.clock().get() & !Timer::ON_WALL == clock.number()
    }
    #[inline(always)]
    pub fn follows_wall(&self) -> bool {
        self.clock().get() & Timer::ON_WALL != 0
    }
    #[inline(always)]
    pub fn follow_wall(&self, me: Locked, follows: bool) {
        if self.follows_wall() != follows {
            me.set(self.clock(), self.clock().get() ^ Timer::ON_WALL);
        }
    }
}
/// How often the time of a timer has come since somebody has read it, as far as that is counted. And whether those who wait know that
/// it has come once more since then: they hear of it once, and `due` stays until somebody reads the timer or asks what it is set to.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct Ticks(i32);
crate::abi::stored_as! { Ticks: i32, Ticks, |ticks: Ticks| ticks.0; }
impl Ticks {
    /// This is more than 0, so whoever only looks at the word takes such a timer for a due one.
    const TOLD: i32 = Ticks::MOST + 1;
    /// There is room for so many.
    const MOST: i32 = feature::MOST_TICKS;
    pub const NONE: Ticks = Ticks(0);
    /// None when there is no room for so many.
    #[inline(always)]
    pub fn of(count: u64) -> Option<Ticks> {
        (count <= Ticks::MOST as u64).then_some(Ticks(count as i32))
    }
    #[inline(always)]
    pub fn count(self) -> u64 {
        (self.0 & Ticks::MOST) as u64
    }
    #[inline(always)]
    pub fn is_told(self) -> bool {
        self.0 & Ticks::TOLD != 0
    }
    #[inline(always)]
    pub fn told(self) -> Ticks {
        Ticks(self.0 | Ticks::TOLD)
    }
    #[inline(always)]
    pub fn untold(self) -> Ticks {
        Ticks(self.0 & Ticks::MOST)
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

// `signalfd`

row! {
    /// The signals that a program reads.
    SignalFile at signal_file, signal_file::WORDS, aligned 4 {
        is_used: Word<bool> = STATE;
        mask: Word<SignalSet> = MASK;
        /// For a change of the mask, and for those who watch it. A signal wakes its process without a list.
        wait: WaitList = WAIT;
    }
}
impl SignalFileId {
    #[inline(always)]
    pub fn row(self) -> &'static SignalFile {
        // SAFETY: every memory has `MAX_SIGNAL_FILES` rows there, and the number of such a file is below that.
        unsafe { row_at(feature::SIGNAL_BASE as u32 * WORD, self.index()) }
    }
}

// `pidfd_open`

row! {
    /// A process, whatever becomes of its number.
    ProcessFile at process_file, process_file::WORDS, aligned 4 {
        /// What this file has heard of the process. The process itself says it, when it ends.
        life: Word<Life> = LIFE;
        pid: Word<Pid> = PID;
        wait: WaitList = WAIT;
    }
}
impl ProcessFileId {
    #[inline(always)]
    pub fn row(self) -> &'static ProcessFile {
        // SAFETY: every memory has `MAX_PROCESS_FILES` rows there, and the number of such a file is below that.
        unsafe { row_at(feature::PROCESS_FILE_BASE as u32 * WORD, self.index()) }
    }
}
/// How many files stand for a process.
#[inline(always)]
pub fn process_files_open() -> &'static Word<u32> {
    // SAFETY: every memory has this word there.
    unsafe { row_at(feature::PROCESS_FILES_OPEN as u32 * WORD, 0) }
}

// Free rows

macro_rules! all_but_used {
    ($($Row:ident: $of:ident;)+) => {$(
        impl $Row {
            /// Everything but the first word, which says whether anybody has it.
            #[inline(always)]
            pub(crate) fn all_but_used(&self) -> &Bytes {
                piece(self, WORD, $of::WORDS - WORD)
            }
        }
    )+};
}
all_but_used! {
    Event: event;
    Timer: timer;
    SignalFile: signal_file;
    ProcessFile: process_file;
    Epoll: epoll;
}
