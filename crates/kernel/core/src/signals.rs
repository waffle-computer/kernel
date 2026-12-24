//! What a signal does to a process, as far as the end of another one can send it: SIGCHLD to a parent, and SIGHUP and SIGCONT
//! to stopped groups that nobody looks after any more. Everything here runs with the lock held.
use crate::ends::{dismiss, finish_when_left};
use crate::terminals::thread_left;
use abi::layout::{ChildNews, Job, Over, ProcessState};
use ground::ids::Slot;
use ground::lock::{Locked, Quiet};
use ground::tables::global;
use ground::tables::processes::{Pid, Process, Reason, Signal, SignalSet, Status};
use ground::word::Word;

const STOPS: SignalSet =
    SignalSet::all_of(&[Signal::STOP, Signal::TSTP, Signal::TTIN, Signal::TTOU]);
const UNCATCHABLE: SignalSet = SignalSet::all_of(&[Signal::KILL, Signal::STOP]);
/// Signals without effect unless handled.
const DISCARDED: SignalSet = SignalSet::all_of(&[
    Signal::CHLD,
    Signal::CONT,
    Signal::URG,
    Signal::WINCH,
    Signal::CANCEL,
]);
/// Mistakes of the program itself.
const FAULTS: SignalSet = SignalSet::all_of(&[
    Signal::ILL,
    Signal::TRAP,
    Signal::BUS,
    Signal::FPE,
    Signal::SEGV,
    Signal::SYS,
]);
/// Of several signals that would end a process, the one it takes first, as on Linux.
fn taken_first(signals: SignalSet) -> Option<Signal> {
    if signals.has(Signal::KILL) {
        return Some(Signal::KILL);
    }
    signals.within(FAULTS).lowest().or(signals.lowest())
}

/// The threads of a process. The first is the row of the process itself.
#[inline(always)]
#[expect(
    clippy::disallowed_methods,
    reason = "`take` ends it, whatever the rows say"
)]
pub fn threads_of(_: Quiet, home: Slot) -> impl Iterator<Item = Slot> {
    core::iter::successors(Some(home), |slot| slot.row().next_thread().get())
        .take(Slot::MOST as usize)
}
pub fn wake_threads(me: Locked, home: Slot) {
    for slot in threads_of(me.quiet(), home) {
        me.wake(slot);
    }
}
/// All rows that may be in use. Behind them is none.
#[inline(always)]
pub fn rows_in_use(_: Quiet) -> impl Iterator<Item = Slot> {
    Slot::first(global::proc_high().get())
}

/// A fatal signal only marks the process. Its own Worker ends it at the next check.
pub fn send(me: Locked, home: Slot, signal: Signal) {
    let row = home.row();
    if row.state().is(ProcessState::Zombie) {
        return;
    }
    replaces(me, home, signal);
    if !row.after().is(Job::None) {
        return send_to_next(me, home, signal);
    }
    // As on Linux: the first thread takes it unless it blocks it, and then any other. If all do, it waits for one.
    let taker = threads_of(me.quiet(), home).find(|slot| !slot.row().blocked().get().has(signal));
    let is_alone = row.threads().is(0) && !row.first_left().get();
    let keeps = if is_alone {
        row.pending()
    } else {
        row.shared()
    };
    send_to(me, taker.unwrap_or(home), signal, keeps);
}
/// The threads of the process are leaving for its next program, and take no more signals. As on Linux: what the mask of that
/// program holds back waits for it, and all else does what it does without a handler.
fn send_to_next(me: Locked, home: Slot, signal: Signal) {
    let row = home.row();
    let sent = SignalSet::of(signal);
    if row.after_mask().get().without(UNCATCHABLE).has(signal) {
        return me.set(row.shared(), row.shared().get().and(sent));
    }
    if !row.ignored().get().and(DISCARDED).has(signal) {
        act(me, home, sent);
    }
}
/// Going on takes back what would stop a process, and the other way round. Going on works even if the signal is blocked.
fn replaces(me: Locked, home: Slot, signal: Signal) {
    if STOPS.has(signal) {
        forget(me, home, SignalSet::of(Signal::CONT));
    }
    if signal == Signal::CONT {
        forget(me, home, STOPS);
        resume(me, home);
    }
}
fn forget(me: Locked, home: Slot, signals: SignalSet) {
    drop(me, home.row().shared(), signals);
    for slot in threads_of(me.quiet(), home) {
        drop(me, slot.row().pending(), signals);
    }
}
#[inline(always)]
fn drop(me: Locked, waiting: &Word<SignalSet>, signals: SignalSet) {
    let before = waiting.get();
    if !before.within(signals).is_empty() {
        me.set(waiting, before.without(signals));
    }
}
/// Send a signal through one thread, to be kept in `keeps` if it cannot be handled now.
fn send_to(me: Locked, slot: Slot, signal: Signal, keeps: &Word<SignalSet>) {
    let row = slot.row();
    let home = row.home().get();
    let process = home.row();
    let caught = process.caught().get().has(signal);
    let blocked = row.blocked().get().has(signal) && signal != Signal::KILL;
    let without_effect = !caught && DISCARDED.has(signal);
    let dropped = without_effect || process.ignored().get().has(signal);
    if dropped && !blocked {
        return;
    }
    me.wake(slot);
    let acts = !caught && !blocked && row.critical().is(0);
    if signal == Signal::KILL || acts {
        return act(me, home, SignalSet::of(signal));
    }
    me.set(keeps, keeps.get().and(SignalSet::of(signal)));
    // A process changes its own mask without the lock, and then looks at what waits. One of us sees the other.
    me.confirm(keeps);
    if !core::ptr::eq(keeps, process.shared()) {
        return settle(me, row);
    }
    // Any thread may have let it in just now. While all hold it back, one may still wait for it, as in `sigwait`.
    for thread in threads_of(me.quiet(), home) {
        settle(me, thread.row());
    }
    if row.blocked().load().has(signal) {
        wake_threads(me, home);
    }
}
/// What the system does with signals that nobody handles.
fn act(me: Locked, home: Slot, signals: SignalSet) {
    if is_spared(home) {
        return;
    }
    if let Some(signal) = taken_first(signals.without(STOPS)) {
        kill(me, home, signal);
    } else if let Some(signal) = signals.lowest() {
        stop(me, home, signal);
    }
}
/// A signal ends the whole process. The first one counts, and of those that find it stopped the one it would take first.
fn kill(me: Locked, home: Slot, signal: Signal) {
    let row = home.row();
    // Its first thread may be the last that leaves for the next program. Then that one must not begin.
    let goes_on = !row.after().is(Job::None);
    if !row.threads().is(0) || row.first_left().get() || goes_on {
        dismiss(me, home, Status::ended_by(signal), Reason::Signal(signal));
        return finish_when_left(me, home);
    }
    let counts = match row.kill().get() {
        None => true,
        Some(Reason::Signal(first)) => comes_first(row, first, signal),
        // It leaves already, and only SIGKILL still says something else.
        Some(Reason::Leaving) => signal == Signal::KILL,
    };
    if counts {
        me.set(row.kill(), Some(Reason::Signal(signal)));
    }
}
/// Whether a process takes `signal` before `first`, which came earlier.
pub fn comes_first(row: &Process, first: Signal, signal: Signal) -> bool {
    let both = SignalSet::of(first).and(SignalSet::of(signal));
    signal == Signal::KILL || !row.stopped().is(None) && taken_first(both) == Some(signal)
}
/// A pending signal may now be fatal.
fn settle(me: Locked, row: &Process) {
    let home = row.home().get();
    let process = home.row();
    // What waits now is for the next program, which has a mask of its own.
    if !process.after().is(Job::None) {
        return;
    }
    let held_back = row.blocked().load().and(process.caught().get());
    let free = row
        .pending()
        .get()
        .and(process.shared().get())
        .without(held_back);
    if free.is_empty() || row.critical().get() > 0 {
        return;
    }
    me.set(row.pending(), row.pending().get().without(free));
    drop(me, process.shared(), free);
    act(
        me,
        home,
        free.without(process.ignored().get()).without(DISCARDED),
    );
}
/// What nobody handles does nothing to process number 1, not even SIGKILL. That ends with the system.
fn is_spared(home: Slot) -> bool {
    global::first().is(Some(home)) && global::over().is(Over::No)
}

// Stopping and going on

/// The default action of a stop signal. A thread that runs stops at its next check, and one that waits stays where it is.
fn stop(me: Locked, home: Slot, signal: Signal) {
    let row = home.row();
    if !row.stopped().is(None) {
        return;
    }
    // Its threads are leaving. Nothing stops that, but the program that follows, if one does.
    if !row.exit().is(None) {
        if !row.after().is(Job::None) {
            me.set(row.shared(), row.shared().get().and(SignalSet::of(signal)));
        }
        return;
    }
    // Nobody could continue it, so only SIGSTOP itself does it.
    if signal != Signal::STOP && is_orphaned(me.quiet(), Group::of(row), None) {
        return;
    }
    me.set(row.stopped(), Some(signal));
    me.add(global::stopped(), 1);
    for thread in threads_of(me.quiet(), home) {
        thread_left(me, thread);
    }
    me.set(row.news(), ChildNews::Stopping);
    // Without the lock, a thread says that it runs and then looks for a stop, or that it doesn't and then whether somebody wants
    // to know. One of us sees the other.
    me.confirm(row.stopped());
    me.confirm(row.news());
    stands_still(me, home);
}
/// Tells the parent of a process that it has stopped, once none of its threads runs. As on Linux, whoever hears of it can rely on
/// the program doing nothing any more. To be asked whenever a thread no longer runs.
pub fn stands_still(me: Locked, home: Slot) {
    let row = home.row();
    let Some(signal) = row.stopped().get() else {
        return;
    };
    if !row.news().is(ChildNews::Stopping) {
        return;
    }
    if !threads_of(me.quiet(), home).any(|slot| slot.row().active().load()) {
        tell_parent(me, row, ChildNews::Stopped, signal);
    }
}
/// SIGCONT continues a process even if it blocks or ignores the signal.
fn resume(me: Locked, home: Slot) {
    let row = home.row();
    if release(me, row) {
        wake_threads(me, home);
        tell_parent(me, row, ChildNews::Continued, Signal::CONT);
    }
}
/// It is no longer stopped, because it goes on or because it is over. Answers whether it was.
pub fn release(me: Locked, row: &Process) -> bool {
    if row.stopped().is(None) {
        return false;
    }
    me.set(row.stopped(), None);
    me.add(global::stopped(), -1);
    true
}
/// `waitid` finds it, and a signal says so.
fn tell_parent(me: Locked, row: &Process, news: ChildNews, signal: Signal) {
    me.set(row.news(), news);
    me.set(row.news_signal(), Some(signal));
    let Some(parent) = row.parent().get() else {
        return;
    };
    let above = parent.row();
    wake_threads(me, parent);
    if above.no_child_stop().get() {
        return;
    }
    me.set(above.child_pid(), row.pid().get());
    me.set(above.child_status(), status_of(news, signal));
    send(me, parent, Signal::CHLD);
}
/// What `wait` says about a child that has stopped or gone on.
#[inline(always)]
pub fn status_of(news: ChildNews, signal: Signal) -> Status {
    match news {
        ChildNews::Stopped => Status::stopped_by(signal),
        ChildNews::Continued | ChildNews::Stopping | ChildNews::None => Status::CONTINUED,
    }
}

// Groups

/// A group of processes, and the session that it belongs to.
#[derive(Clone, Copy)]
pub struct Group {
    pub group: Pid,
    session: Pid,
}
impl Group {
    #[inline(always)]
    pub fn of(row: &Process) -> Group {
        Group {
            group: row.group().get(),
            session: row.session().get(),
        }
    }
    /// Another group of the same session.
    #[inline(always)]
    fn is_beside(self, other: Group) -> bool {
        self.session == other.session && self.group != other.group
    }
}
fn is_alive(row: &Process) -> bool {
    matches!(
        row.state().get(),
        Some(ProcessState::Running | ProcessState::Ready)
    )
}
/// Whether no member's parent is in the same session but another group: then no shell there looks after the group. `without`
/// is a process that is about to end.
pub fn is_orphaned(quiet: Quiet, group: Group, without: Option<Slot>) -> bool {
    !rows_in_use(quiet).any(|slot| is_looked_after(slot, group, without))
}
fn is_looked_after(slot: Slot, group: Group, without: Option<Slot>) -> bool {
    let row = slot.row();
    if Some(slot) == without || !is_alive(row) || !row.group().is(group.group) {
        return false;
    }
    let Some(parent) = row.parent().get() else {
        return false;
    };
    // As on Linux: process number 1 looks after nobody's jobs.
    let is_there =
        Some(parent) != without && is_alive(parent.row()) && !global::first().is(Some(parent));
    is_there && Group::of(parent.row()).is_beside(group)
}
fn has_stopped(quiet: Quiet, group: Pid) -> bool {
    rows_in_use(quiet)
        .map(Slot::row)
        .any(|row| row.group().is(group) && !row.stopped().is(None))
}
/// `slot` ends. Groups that it looked after, or that it was the last link of, may hold stopped processes that nobody would
/// continue. A group that comes twice has nobody stopped the second time.
pub fn leave_groups(me: Locked, slot: Slot) {
    if global::stopped().is(0) {
        return;
    }
    let own = Group::of(slot.row());
    let parent = slot.row().parent().get();
    if parent.is_some_and(|parent| Group::of(parent.row()).is_beside(own)) {
        let_go(me, own, slot);
    }
    for child in rows_in_use(me.quiet()).map(Slot::row) {
        if is_alive(child) && child.parent().is(Some(slot)) && Group::of(child).is_beside(own) {
            let_go(me, Group::of(child), slot);
        }
    }
}
fn let_go(me: Locked, group: Group, without: Slot) {
    if !has_stopped(me.quiet(), group.group) || !is_orphaned(me.quiet(), group, Some(without)) {
        return;
    }
    signal_group(me, group.group, Signal::HUP, Some(without));
    signal_group(me, group.group, Signal::CONT, Some(without));
}
/// All processes of a group get a signal, but for one that is about to end.
pub fn signal_group(me: Locked, group: Pid, signal: Signal, without: Option<Slot>) {
    for slot in rows_in_use(me.quiet()) {
        let row = slot.row();
        let is_process = !row.state().is(ProcessState::Free) && row.home().is(slot);
        if Some(slot) != without && is_process && row.group().is(group) {
            send(me, slot, signal);
        }
    }
}
