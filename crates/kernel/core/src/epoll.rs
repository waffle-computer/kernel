//! `epoll`. A program says once what it watches. Each watch stays on the lists of its file, and whoever changes the file puts it on
//! the list of those with something to tell. So a wait costs as much as there is news, however many files are watched.
use crate::calls::Behind;
use crate::ready::{Now, Unsaid, readiness};
use crate::waits::make_ready;
use abi::questions::Ready;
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
/// Nobody says when these files are ready, so whoever asks looks at them.
#[inline(always)]
fn look_at_quiet(locked: Locked, thread: Slot, now: Now, epoll: EpollId) -> Result<(), Unsaid> {
    let looked = epoll.row().looked();
    let mut next = looked.get();
    for _ in 0..WatchId::MOST {
        let Some(watch) = next else {
            break;
        };
        let row = watch.row();
        if !row.is_ready().get() && news_of(locked, thread, now, watch)?.is_any() {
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
/// Whether an `epoll_wait` would bring anything, for whoever watches or polls the `epoll` itself.
#[inline(always)]
pub fn has_news(locked: Locked, thread: Slot, now: Now, epoll: EpollId) -> Result<bool, Unsaid> {
    look_at_quiet(locked, thread, now, epoll)?;
    let mut next = epoll.row().first_ready().get();
    for _ in 0..WatchId::MOST {
        let Some(watch) = next else {
            break;
        };
        if news_of(locked, thread, now, watch)?.is_any() {
            return Ok(true);
        }
        next = watch.row().ready_after().get();
    }
    Ok(false)
}
