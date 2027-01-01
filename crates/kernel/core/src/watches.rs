//! The files that an `epoll` watches. Each watch is on the lists of its file, so that whoever changes the file finds it there.
use crate::calls::Behind;
use crate::epoll::news_of;
use crate::ready::{Halt, Lists, Now, has_moment, lists_of};
use crate::sockets;
use crate::waits::{look_again, make_ready};
use abi::layout::{Errno, FileKind, feature};
use abi::questions::Ready;
use ground::Cut;
use ground::free::Fresh;
use ground::ids::{EpollId, FileId, Slot, WatchId};
use ground::lock::{Locked, Quiet};
use ground::tables::events::{Events, First, Link, Watch};

/// What an `epoll` hears of one descriptor, and the number that it tells the program then.
#[derive(Clone, Copy)]
pub struct Asked {
    pub events: Events,
    pub data: u64,
}

#[inline(always)]
pub fn find(_: Quiet, epoll: EpollId, file: FileId, fd: i32) -> Option<WatchId> {
    WatchId::first(WatchId::MOST).find(|watch| {
        let row = watch.row();
        row.epoll().is(Some(epoll)) && row.file().is(file) && row.fd().is(fd)
    })
}
/// The `epoll` watches one more descriptor.
#[inline(always)]
pub fn add(
    me: Locked,
    thread: Slot,
    now: Now,
    epoll: EpollId,
    file: FileId,
    fd: i32,
    asked: Asked,
) -> Result<(), Halt> {
    let inner = epoll_of(file);
    if inner.is_some_and(|inner| is_too_deep(me.quiet(), epoll, inner)) {
        return Err(Errno::ELOOP.into());
    }
    let free = WatchId::first(WatchId::MOST).find_map(|watch| Fresh::of(me.quiet(), watch));
    let new = free.ok_or(Errno::ENOSPC)?;
    // The last thing that Linux looks at too.
    if inner.is_some() && file.row().watches().get() >= MOST_ON_EPOLL {
        return Err(Errno::EINVAL.into());
    }
    me.fill(new.field(Watch::file), file);
    me.fill(new.field(Watch::fd), fd);
    me.fill(new.field(Watch::is_ready), false);
    for number in 0..feature::LINKS as u32 {
        me.fill(new.field(|row| row.links().at(number).list()), 0);
    }
    let row = new.id().row();
    me.set(row.epoll(), Some(epoll));
    me.add(file.row().watches(), 1);
    me.add(epoll.row().count(), 1);
    ask(me, thread, now, new.id(), asked)
}
/// It asks for something else from now on. As on Linux, one that is on the list of those with something to tell keeps its place there,
/// and nobody hears of that.
#[inline(always)]
pub fn change(
    me: Locked,
    thread: Slot,
    now: Now,
    watch: WatchId,
    asked: Asked,
) -> Result<(), Halt> {
    leave_files(me, watch);
    ask(me, thread, now, watch, asked)
}
/// Puts a watch that is on no list of its file on those, and tells what there is already. A timer that comes due later wakes nobody
/// then. Whoever waits by now sleeps without that moment, so it has to look once more.
#[inline(always)]
fn ask(me: Locked, thread: Slot, now: Now, watch: WatchId, asked: Asked) -> Result<(), Halt> {
    let row = watch.row();
    me.set(row.events(), asked.events);
    me.set(row.data_low(), asked.data as u32);
    me.set(row.data_high(), (asked.data >> u32::BITS) as u32);
    join_lists(me, watch);
    let has_news = news_of(me, thread, now, watch)?.is_any();
    if has_news && !row.is_ready().get() {
        make_ready(me, watch);
    }
    if let Some(epoll) = row.epoll().get().filter(|_| has_moment(me)) {
        look_again(me, epoll.row().wait());
    }
    Ok(())
}
/// The `epoll` watches this no more.
pub fn drop_watch(me: Locked, watch: WatchId) {
    let row = watch.row();
    if row.is_ready().get() {
        tell_no_more(me, watch);
    }
    leave_files(me, watch);
    if let Some(epoll) = row.epoll().get() {
        me.add(epoll.row().count(), -1);
    }
    me.add(row.file().get().row().watches(), -1);
    me.set(row.epoll(), None);
}
/// The last one who has this open file lets go of it. There may be more watches than one change can drop, so each is over with its
/// savepoint. The file counts them, so nobody looks at the rows behind the last one.
#[inline(never)]
pub fn drop_all_of(me: Locked, file: FileId) {
    for watch in WatchId::first(WatchId::MOST) {
        let row = watch.row();
        if !row.epoll().is(None) && row.file().is(file) {
            drop_watch(me, watch);
            me.savepoint();
            if file.row().watches().is(0) {
                return;
            }
        }
    }
}
/// The same for an `epoll`.
#[inline(never)]
pub fn drop_all_in(me: Locked, epoll: EpollId) {
    for watch in WatchId::first(WatchId::MOST) {
        if watch.row().epoll().is(Some(epoll)) {
            drop_watch(me, watch);
            me.savepoint();
        }
    }
}
/// So many watches move in one change. Each writes down up to 20 words, and there is room for 16384 of them. A program that has more
/// for one socket hears that there is no room.
const MOST_MOVED: u32 = 256;
/// A socket has got pipes or lost them, and with them its lists are others. Those who watch it go there, and look what it says now.
#[inline(always)]
pub fn follow(me: Locked, file: FileId) -> Result<(), Errno> {
    let count = file.row().watches().get();
    if count > MOST_MOVED {
        return Err(Errno::ENOBUFS);
    }
    if count > 0 {
        move_all_of(me, file);
    }
    Ok(())
}
#[inline(never)]
fn move_all_of(me: Locked, file: FileId) {
    for watch in WatchId::first(WatchId::MOST) {
        let row = watch.row();
        if row.epoll().is(None) || !row.file().is(file) {
            continue;
        }
        leave_files(me, watch);
        let want = row.events().get().want();
        join_these(
            me,
            watch,
            sockets::lists_of(me, file.row().socket().get(), want),
        );
        make_ready(me, watch);
    }
}

// The lists of a file

fn join_lists(me: Locked, watch: WatchId) {
    let row = watch.row();
    let file = row.file().get();
    let [_, second] = row.links();
    join_these(
        me,
        watch,
        lists_of(me, file, row.events().get().want(), Ready::NOTHING),
    );
    let epoll = row.epoll().get().filter(|_| is_quiet(file));
    if let Some(epoll) = epoll {
        join(me, watch, second, epoll.row().looked());
    }
}
#[inline(always)]
fn join_these(me: Locked, watch: WatchId, [some, more]: Lists) {
    let [first, second] = watch.row().links();
    if let Some(list) = some {
        join(me, watch, first, &list.watch);
    }
    if let Some(list) = more {
        join(me, watch, second, &list.watch);
    }
}
/// Whether nobody says when such a file gets ready, so that the `epoll` has to look. Each has one list only.
#[inline(always)]
fn is_quiet(file: FileId) -> bool {
    matches!(
        Behind::of(file.row().kind().get()),
        Behind::Timer | Behind::Signals | Behind::Epoll
    )
}
fn leave_files(me: Locked, watch: WatchId) {
    let [first, second] = watch.row().links();
    leave(me, first);
    leave(me, second);
}
/// Puts a watch first on the list that `first` begins.
#[inline(always)]
fn join(me: Locked, watch: WatchId, link: &Link, first: &First) {
    let after = first.get();
    me.set(link.list(), Link::name_of(first));
    me.set(&link.after, after);
    me.set(&link.before, None);
    if let Some(after) = after {
        me.set(&after.link_on(first).before, Some(watch));
    }
    me.set(first, Some(watch));
}
#[inline(never)]
fn leave(me: Locked, link: &'static Link) {
    let Some(first) = link.first() else {
        return;
    };
    let (before, after) = (link.before.get(), link.after.get());
    if let Some(after) = after {
        me.set(&after.link_on(first).before, before);
    }
    let place = before.map_or(first, |before| &before.link_on(first).after);
    me.set(place, after);
    me.set(link.list(), 0);
}

// The list of those that have something to tell

/// Takes a watch from that list. Nobody may call `make_ready` for it later in the same change: that doesn't write down what its
/// neighbours were, because nobody looks at them when it isn't on the list. Whoever looks at a timer that is due does that, so a
/// change looks at all timers first.
pub fn tell_no_more(me: Locked, watch: WatchId) {
    let row = watch.row();
    let Some(epoll) = row.epoll().get().map(EpollId::row) else {
        return;
    };
    let (before, after) = (row.ready_before().get(), row.ready_after().get());
    let to_after = after.map_or(epoll.last_ready(), |after| after.row().ready_before());
    let to_before = before.map_or(epoll.first_ready(), |before| before.row().ready_after());
    me.set(to_after, before);
    me.set(to_before, after);
    me.set(row.is_ready(), false);
}
/// Puts a watch last on that list again. Unlike `make_ready` this comes after `tell_no_more` in the same change. Nothing is new, so
/// nobody is woken.
#[inline(always)]
pub fn tell_again(me: Locked, watch: WatchId) {
    let row = watch.row();
    let Some(epoll) = row.epoll().get().map(EpollId::row) else {
        return;
    };
    let last = epoll.last_ready().get();
    let place = last.map_or(epoll.first_ready(), |last| last.row().ready_after());
    me.set(row.ready_before(), last);
    me.set(row.ready_after(), None);
    me.set(row.is_ready(), true);
    me.set(place, Some(watch));
    me.set(epoll.last_ready(), Some(watch));
}

/// Takes those before `first` from the list of an `epoll`, or all of them without one, because they have nothing to tell any more. On
/// the list they would keep their next news from waking anybody. They go together: that writes down one word for each, and three when
/// they go one by one. What `tell_no_more` says about `make_ready` goes for them too.
#[inline(always)]
pub fn tell_no_more_before(me: Locked, epoll: EpollId, first: Option<WatchId>) {
    let list = epoll.row();
    let mut next = list.first_ready().get();
    if next == first {
        return;
    }
    for _ in 0..WatchId::MOST {
        let Some(watch) = next.filter(|_| next != first) else {
            break;
        };
        let row = watch.row();
        me.set(row.is_ready(), false);
        // A pipe has to hear again that somebody wants room in it.
        lists_of(
            me,
            row.file().get(),
            row.events().get().want(),
            Ready::NOTHING,
        );
        next = row.ready_after().get();
    }
    let place = first.map_or(list.last_ready(), |first| first.row().ready_before());
    me.set(list.first_ready(), first);
    me.set(place, None);
}

// An `epoll` that watches others

/// How many may watch each other in a row.
const DEEPEST: u32 = 4;
/// So often an `epoll` can itself be watched by others. How many files it watches is not limited by this. Linux has limits for this
/// too, which count the ways that lead up from a file.
const MOST_ON_EPOLL: u32 = 32;
/// They may not watch each other in a circle either.
#[inline(always)]
fn is_too_deep(held: Quiet, epoll: EpollId, inner: EpollId) -> bool {
    if inner == epoll {
        return true;
    }
    let below = longest(held, inner, epoll.bit(), |outer, inner| (outer, inner));
    let above = longest(held, epoll, 0, |outer, inner| (inner, outer));
    below + above + 1 > DEEPEST
}
#[inline(always)]
fn epoll_of(file: FileId) -> Option<EpollId> {
    if file.row().kind().is(FileKind::Epoll) {
        Some(file.row().epoll().get())
    } else {
        None
    }
}
/// How many come one after the other from this one on, or more than there may be when one of `banned` is among them. `way` says for two of
/// them, of which the first watches the second, from which one it leads to which. All that are equally far are looked at together.
#[inline(always)]
fn longest(
    _: Quiet,
    epoll: EpollId,
    banned: u64,
    way: impl Fn(EpollId, EpollId) -> (EpollId, EpollId),
) -> u32 {
    let mut here = epoll.bit();
    for steps in 0..=DEEPEST {
        let mut next = 0;
        for row in WatchId::first(WatchId::MOST).map(WatchId::row) {
            let ends = row.epoll().get().zip(epoll_of(row.file().get()));
            let Some((from, to)) = ends.map(|(outer, inner)| way(outer, inner)) else {
                continue;
            };
            if here & from.bit() != 0 {
                next |= to.bit();
            }
        }
        if next == 0 {
            return steps;
        }
        if next & banned != 0 {
            break;
        }
        here = next;
    }
    DEEPEST + 1
}
