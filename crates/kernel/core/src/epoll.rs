//! `epoll`. A program says once what it watches. Each watch stays on the lists of its file, and whoever changes the file puts it on
//! the list of those with something to tell. So a wait costs as much as there is news, however many files are watched.
use crate::calls::{Behind, Caller, begin};
use crate::held::{Step, opened};
use crate::polls;
use crate::ready::{Halt, Now, Unsaid, asking, lists_of, readiness, wait_for_any};
use crate::waits::{MOST_BESIDE_WAKES, make_ready, wait_in};
use crate::watches::{
    Asked, add, change, drop_all_in, drop_watch, find, tell_again, tell_no_more,
    tell_no_more_before,
};
use abi::layout::{EpollControl, Errno, FileKind, feature, kernel, record, store};
use abi::questions::{Ready, Want};
use abi::{Answer, Numbered, Reply, Stop};
use ground::free::Fresh;
use ground::ids::{EpollId, Slot, WatchId};
use ground::lock::{Locked, Outside};
use ground::tables::area::STAGE_BYTES;
use ground::tables::events::Events;
use ground::tables::files::Descriptor;

#[inline(always)]
pub fn make(me: Locked) -> Result<EpollId, Errno> {
    let free = EpollId::first(EpollId::MOST).find_map(|epoll| Fresh::of(me.quiet(), epoll));
    let new = free.ok_or(Errno::EMFILE)?;
    new.clear(me.quiet());
    me.set(new.id().row().is_used(), true);
    Ok(new.id())
}

// What it watches

/// Begins, ends or changes the watching of `fd`.
#[unsafe(no_mangle)]
pub extern "C" fn epoll_control(
    caller: u32,
    epoll: i32,
    how: i32,
    fd: i32,
    events: i32,
    data: u64,
) -> Answer {
    let (me, mut outside) = begin(caller);
    let asked = Asked {
        events: Events::from_program(events),
        data,
    };
    asking(&mut outside, me, |locked, now| {
        control(
            locked,
            me,
            now,
            epoll,
            EpollControl::from_number(how),
            fd,
            asked,
        )
    })
    .map_err(|stop| match stop {
        Stop::Refused(refusal) => refusal,
        // It waits for nothing.
        _ => ground::trap(),
    })
    .into()
}
#[inline(always)]
fn control(
    locked: Locked,
    me: Caller,
    now: Now,
    epoll: i32,
    how: Option<EpollControl>,
    fd: i32,
    asked: Asked,
) -> Result<(), Halt> {
    let own = me.descriptor(epoll).map(Descriptor::file);
    let file = me.descriptor(fd).map(Descriptor::file);
    let (Some(own), Some(file)) = (own, file) else {
        return Err(Errno::EBADF.into());
    };
    // All of this is in the order of Linux. These are always ready, and nobody may watch them.
    let behind = Behind::of(file.row().kind().get());
    if matches!(behind, Behind::Store | Behind::Terminal) {
        return Err(Errno::EPERM.into());
    }
    if !own.row().kind().is(FileKind::Epoll) || own == file {
        return Err(Errno::EINVAL.into());
    }
    // Only a new watch may be exclusive, and none on another epoll.
    let is_plain_new = matches!(how, Some(EpollControl::Add)) && !matches!(behind, Behind::Epoll);
    if asked.events.is_exclusive() && !(is_plain_new && asked.events.may_be_exclusive()) {
        return Err(Errno::EINVAL.into());
    }
    let epoll = own.row().epoll().get();
    let watch = find(locked.quiet(), epoll, file, fd);
    match (how, watch) {
        (Some(EpollControl::Add), Some(_)) => Err(Errno::EEXIST.into()),
        (Some(EpollControl::Add), None) => add(locked, me.slot, now, epoll, file, fd, asked),
        (None, _) => Err(Errno::EINVAL.into()),
        (_, None) => Err(Errno::ENOENT.into()),
        (Some(EpollControl::Mod), Some(watch)) if watch.row().events().get().is_exclusive() => {
            Err(Errno::EINVAL.into())
        }
        (Some(EpollControl::Mod), Some(watch)) => change(locked, me.slot, now, watch, asked),
        (Some(EpollControl::Del), Some(watch)) => {
            drop_watch(locked, watch);
            Ok(())
        }
    }
}

// News

/// What a watch has to tell now.
#[inline(always)]
pub fn news_of(locked: Locked, thread: Slot, now: Now, watch: WatchId) -> Result<Ready, Unsaid> {
    let row = watch.row();
    let events = row.events().get();
    if !events.is_any() {
        return Ok(Ready::NOTHING);
    }
    let ready = readiness(locked, thread, now, row.file().get(), events.want()).unpack()?;
    Ok(events.of(ready))
}
/// Nobody says when these files are ready, so whoever asks looks at them. It looks at each, also at those that have something to
/// tell already, and asks whether there is something to read, also when nobody wants to hear that: then no timer behind any of them
/// comes due later in the same change, see `tell_no_more`.
#[inline(always)]
fn look_at_quiet(locked: Locked, thread: Slot, now: Now, epoll: EpollId) -> Result<(), Unsaid> {
    let looked = epoll.row().looked();
    let mut next = looked.get();
    for _ in 0..WatchId::MOST {
        let Some(watch) = next else {
            break;
        };
        let row = watch.row();
        let ready = readiness(locked, thread, now, row.file().get(), Want::READ).unpack()?;
        let news = row.events().get().of(ready);
        if news.is_any() && !row.is_ready().get() {
            // Whoever wants to hear only of changes has heard of it: looking at a timer that is due tells its list. Only signals
            // tell nobody.
            let kind = row.file().get().row().kind().get();
            let is_known =
                row.events().get().is_edge() && !matches!(Behind::of(kind), Behind::Signals);
            if !is_known {
                make_ready(locked, watch);
            }
        }
        next = watch.link_on(looked).after.get();
    }
    Ok(())
}
/// Whether an `epoll_wait` would bring anything, for whoever watches or polls the `epoll` itself. Nothing that this rests on changes
/// while somebody asks, so one change finds it out once for each `epoll`, however many ask for it.
#[inline(always)]
pub fn has_news(locked: Locked, thread: Slot, now: Now, epoll: EpollId) -> Result<bool, Unsaid> {
    let area = locked.worker().area();
    let (asked, with_news) = (area.epolls_asked(), area.epolls_with_news());
    let own = epoll.bit();
    if asked.get() & own != 0 {
        return Ok(with_news.get() & own != 0);
    }
    look_at_quiet(locked, thread, now, epoll)?;
    let first = first_with_news(locked, thread, now, epoll)?;
    tell_no_more_before(locked, epoll, first)?;
    let has_news = first.is_some();
    with_news.put((with_news.get() & !own) | (own * has_news as u64));
    asked.put(asked.get() | own);
    Ok(has_news)
}
#[inline(always)]
fn first_with_news(
    locked: Locked,
    thread: Slot,
    now: Now,
    epoll: EpollId,
) -> Result<Option<WatchId>, Unsaid> {
    let mut next = epoll.row().first_ready().get();
    for _ in 0..WatchId::MOST {
        let Some(watch) = next else {
            break;
        };
        if news_of(locked, thread, now, watch)?.is_any() {
            break;
        }
        next = watch.row().ready_after().get();
    }
    Ok(next)
}
/// What looking at all files writes down beside the wakes. A timer that comes due has three words, and may have somebody in every
/// word of its list. In `tell_no_more_before` each watch has one, and each `epoll` two. A watch that asks for room in a pipe once more
/// has another one, but no timer has woken that, so it takes it from its wake.
const MOST_OF_LOOKS: i32 =
    feature::MAX_TIMERS * (3 + kernel::MASK_WORDS) + feature::MAX_WATCHES + 2 * feature::MAX_EPOLLS;
// A `poll` also has three for each file that it waits for.
const _: () = assert!(MOST_BESIDE_WAKES >= MOST_OF_LOOKS + 3 * polls::MOST as i32);

// Waiting for it

const EVENT_BYTES: u32 = record::EVENT_BYTES;
/// Of so many events the answers have room on the stage. A program that wants more finds the others with its next call.
const MOST: u32 = STAGE_BYTES / EVENT_BYTES;
// Telling one writes down eight words at most: three take it from the list, and five put it there again. One that has nothing to tell
// any more only leaves, and may ask for room in a pipe. All that has no place beside `MOST_OF_LOOKS`, so `wait` begins anew before it.
const _: () = assert!(store::UNDO_PAIRS as u32 >= 8 * MOST + 4 * (WatchId::MOST - MOST));

/// Puts up to `most` events on the stage, as the program gets them, and answers how many. It waits for the first one, and is 0
/// only for a call that is late.
#[unsafe(no_mangle)]
pub extern "C" fn epoll_wait(caller: u32, epoll: i32, most: u32, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    wait(&mut outside, me, epoll, most.min(MOST), Step(how)).into()
}
#[inline(always)]
fn wait(outside: &mut Outside, me: Caller, fd: i32, most: u32, step: Step) -> Result<u32, Stop> {
    asking(outside, me, |locked, now| {
        let file = opened(me, fd, step)?;
        if !file.row().kind().is(FileKind::Epoll) {
            return Err(Errno::EINVAL.into());
        }
        let epoll = file.row().epoll().get();
        look_at_quiet(locked, me.slot, now, epoll)?;
        // What the timers have told stays, whatever becomes of the call, see `MOST`.
        locked.savepoint();
        let told = tell_all(locked, me, now, epoll, most)?;
        if told > 0 || step.is_late() {
            return Ok(told);
        }
        let seen = wait_in(locked, me, file, epoll.row().wait());
        Err(wait_for_any(me, seen).into())
    })
}
/// Goes through those that had something to tell when it began. All of that is one change, so no event is lost when a file turns
/// out to be of a kind that Rust doesn't know yet.
#[inline(always)]
fn tell_all(
    locked: Locked,
    me: Caller,
    now: Now,
    epoll: EpollId,
    most: u32,
) -> Result<u32, Unsaid> {
    let row = epoll.row();
    let last = row.last_ready().get();
    let mut told = 0;
    for _ in 0..WatchId::MOST {
        let Some(watch) = row.first_ready().get().filter(|_| told < most) else {
            break;
        };
        told += tell(locked, me, now, watch, told)?;
        if Some(watch) == last {
            break;
        }
    }
    Ok(told)
}
/// Tells the program what a watch has, if it still has anything. Answers how many events that is.
#[inline(always)]
fn tell(locked: Locked, me: Caller, now: Now, watch: WatchId, index: u32) -> Result<u32, Unsaid> {
    let row = watch.row();
    let events = row.events().get();
    let news = news_of(locked, me.slot, now, watch)?;
    tell_no_more(locked, watch);
    if news.is_any() {
        let data = (row.data_high().get() as u64) << u32::BITS | row.data_low().get() as u64;
        let place = me.area().staged(index * EVENT_BYTES);
        place.put_long(0, news.bits() as u64);
        place.put_long(8, data);
    }
    if news.is_any() && events.is_once() {
        locked.set(row.events(), events.after_shot());
    } else if news.is_any() && !events.is_edge() {
        // It is told again as long as it is so.
        tell_again(locked, watch);
    } else {
        // It waits for the next change. A pipe has to hear that somebody wants room in it.
        lists_of(locked, row.file().get(), events.want())?;
    }
    Ok(news.is_any() as u32)
}
/// Before it closes it watches nothing any more.
pub fn empty(me: Locked, epoll: EpollId) {
    if !epoll.row().count().is(0) {
        drop_all_in(me, epoll);
    }
}
/// Nobody has it any more.
#[inline(always)]
pub fn close(me: Locked, epoll: EpollId) {
    me.set(epoll.row().is_used(), false);
}
