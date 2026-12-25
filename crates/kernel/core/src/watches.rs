//! The files that an `epoll` watches. Each watch is on the lists of its file, so that whoever changes the file finds it there.
use crate::ready::{Unsaid, lists_of};
use abi::Numbered;
use ground::Cut;
use ground::ids::{EpollId, WatchId};
use ground::lock::Locked;

// The list of those that have something to tell

/// Takes those before `first` from the list of an `epoll`, or all of them without one, because they have nothing to tell any more. On
/// the list they would keep their next news from waking anybody. They go together: that writes down one word for each, and three when
/// they go one by one. Nobody may call `make_ready` for one of them later in the same change: that doesn't write down what its neighbours
/// were, because nobody looks at them when it isn't on the list. Whoever looks at a timer that is due does that, so a change looks at
/// all timers first.
#[inline(always)]
pub fn tell_no_more_before(
    me: Locked,
    epoll: EpollId,
    first: Option<WatchId>,
) -> Result<(), Unsaid> {
    let list = epoll.row();
    let mut next = list.first_ready().get();
    if next == first {
        return Ok(());
    }
    for _ in 0..WatchId::MOST {
        let Some(watch) = next.filter(|_| next != first) else {
            break;
        };
        let row = watch.row();
        me.set(row.is_ready(), false);
        // A pipe has to hear again that somebody wants room in it.
        lists_of(me, row.file().get(), row.events().get().want())?;
        next = row.ready_after().get();
    }
    let place = first.map_or(list.last_ready(), |first| first.row().ready_before());
    me.set(list.first_ready(), first);
    me.set(place, None);
    Ok(())
}
