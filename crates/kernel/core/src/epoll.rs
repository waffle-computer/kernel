//! `epoll`. A program says once what it watches. Each watch stays on the lists of its file, and whoever changes the file puts it on
//! the list of those with something to tell. So a wait costs as much as there is news, however many files are watched.
use crate::calls::Behind;
use crate::polls;
use crate::ready::{Now, Unsaid, readiness};
use crate::waits::{MOST_BESIDE_WAKES, make_ready};
use crate::watches::tell_no_more_before;
use abi::Numbered;
use abi::layout::feature;
use abi::questions::{Ready, Want};
use ground::ids::{EpollId, Slot, WatchId};
use ground::lock::Locked;

// News

/// What a watch has to tell now.
#[inline(always)]
fn news_of(locked: Locked, thread: Slot, now: Now, watch: WatchId) -> Result<Ready, Unsaid> {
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
/// comes due later in the same change, see `tell_no_more_before`.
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
// What a `poll` writes down beside the wakes: two words for each watch and each `epoll` in `tell_no_more_before`, and three for each
// file that it waits for.
const _: () = assert!(
    MOST_BESIDE_WAKES >= 2 * (feature::MAX_WATCHES + feature::MAX_EPOLLS) + 3 * polls::MOST as i32
);
