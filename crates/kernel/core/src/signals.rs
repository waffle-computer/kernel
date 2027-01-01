//! What a signal does to a process, as far as the end of another one can send it: SIGCHLD to a parent, and SIGHUP and SIGCONT
//! to stopped groups that nobody looks after any more. Everything here runs with the lock held.
use crate::calls::Caller;
use crate::ends::{dismiss, finish_when_left};
use crate::groups::{Group, is_orphaned};
use crate::signal_files;
use crate::waits::end_call;
use abi::layout::{ChildNews, Job, Left, Over, ProcessState};
use ground::ids::Slot;
use ground::lock::{Locked, Quiet};
use ground::tables::global;
use ground::tables::processes::{Process, Reason, Signal, SignalSet, Status};
use ground::word::Word;

pub const STOPS: SignalSet =
    SignalSet::all_of(&[Signal::STOP, Signal::TSTP, Signal::TTIN, Signal::TTOU]);
/// No program can handle, ignore or hold back these.
pub const UNCATCHABLE: SignalSet = SignalSet::all_of(&[Signal::KILL, Signal::STOP]);
/// Signals without effect unless handled.
pub const DISCARDED: SignalSet = SignalSet::all_of(&[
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

/// A signal for each process of a group, or for all. As on Linux, a child that one of them is making right now gets it as well: it
/// comes after the fork then.
pub fn send_to_each(me: Locked, home: Slot, signal: Signal) {
    let row = home.row();
    send(me, home, signal);
    if is_over(row) {
        return;
    }
    let waits = row.shared().get().has(signal);
    let does_nothing = row.ignored().get().has(signal) || is_discarded(row, signal);
    for thread in threads_of(me.quiet(), home) {
        let thread = thread.row();
        let before = thread.meanwhile().get().without(replaced_by(signal));
        let acts_later = !thread.critical().is(0) || STOPS.has(signal);
        let is_for_child = waits || acts_later && !does_nothing;
        let more = if is_for_child {
            SignalSet::of(signal)
        } else {
            SignalSet::NONE
        };
        change(me, thread.meanwhile(), before.and(more));
    }
}
/// The first part begins that no signal may cut short, so a child that is made in it gets what comes from now on. What has come
/// just now came since the program last looked for signals, so that is for the child too: it waits for its handler, or has stopped
/// the process.
#[inline(always)]
pub fn begin_meanwhile(me: Locked, caller: Caller) {
    let waits = caller.process.shared().get();
    let open = waits.without(caller.thread.blocked().get());
    let word = caller.thread.meanwhile();
    let counts = open.and(stop_of(caller.process));
    change(me, word, word.get().within(counts));
}
/// What a child gets that this thread makes now.
#[inline(always)]
pub fn for_child(me: Caller) -> SignalSet {
    let word = me.thread.meanwhile().get();
    if me.thread.critical().is(0) {
        return word.within(stop_of(me.process));
    }
    word
}
#[inline(always)]
fn stop_of(process: &Process) -> SignalSet {
    process
        .stopped()
        .get()
        .map_or(SignalSet::NONE, SignalSet::of)
}
/// Whether a signal waits that ends the process as soon as this thread is through with what no signal may cut short. As on Linux
/// it makes no child any more.
#[inline(always)]
pub fn will_end(me: Caller) -> bool {
    let (thread, process) = (me.thread, me.process);
    let waiting = thread.pending().get().and(process.shared().get());
    let deadly = waiting
        .without(thread.blocked().get())
        .without(process.caught().get())
        .without(process.ignored().get())
        .without(DISCARDED)
        .without(STOPS);
    !deadly.is_empty() && !is_spared(thread.home().get())
}
#[inline(always)]
fn is_discarded(process: &Process, signal: Signal) -> bool {
    DISCARDED.has(signal) && !process.caught().get().has(signal)
}
/// A signal for this process alone. A fatal one only marks it. Its own Worker ends it at the next check.
pub fn send(me: Locked, home: Slot, signal: Signal) {
    let row = home.row();
    if row.state().is(ProcessState::Zombie) {
        return;
    }
    replaces(me, home, signal);
    if !row.after().is(Job::None) {
        return send_to_next(me, home, signal);
    }
    if !row.shared().get().has(signal) {
        forget_handled(me, home, signal);
    }
    // As on Linux: the first thread takes it unless it blocks it, and then any other. If all do, it waits for one.
    let taker = threads_of(me.quiet(), home).find(|slot| !slot.row().blocked().get().has(signal));
    send_to(me, taker.unwrap_or(home), signal, row.shared());
}
/// The same signal went to the whole group once and was handled since. This one is not for a child.
#[inline(always)]
fn forget_handled(me: Locked, home: Slot, signal: Signal) {
    for thread in threads_of(me.quiet(), home) {
        let thread = thread.row();
        if thread.critical().is(0) {
            drop(me, thread.meanwhile(), SignalSet::of(signal));
        }
    }
}
/// The threads of the process are leaving for its next program, and take no more signals. As on Linux: what the mask of that
/// program holds back waits for it, and all else does what it does without a handler.
fn send_to_next(me: Locked, home: Slot, signal: Signal) {
    let row = home.row();
    if row.after_mask().get().without(UNCATCHABLE).has(signal) {
        return keep(me, row.shared(), signal);
    }
    if !row.ignored().get().and(DISCARDED).has(signal) {
        act(me, home, signal);
    }
}
/// Going on takes back what would stop a process, and the other way round. Going on works even if the signal is blocked.
#[inline(always)]
fn replaces(me: Locked, home: Slot, signal: Signal) {
    if STOPS.has(signal) || signal == Signal::CONT {
        take_back(me, home, signal);
    }
}
/// Those that don't wait any more once this one has come.
#[inline(always)]
fn replaced_by(signal: Signal) -> SignalSet {
    if signal == Signal::CONT {
        return STOPS;
    }
    if STOPS.has(signal) {
        return SignalSet::of(Signal::CONT);
    }
    SignalSet::NONE
}
// Not inlined, because every signal comes by here and few of them are these.
#[inline(never)]
fn take_back(me: Locked, home: Slot, signal: Signal) {
    forget(me, home, replaced_by(signal));
    if signal == Signal::CONT {
        resume(me, home);
    }
}
/// These signals don't wait any more, neither for the process nor for one of its threads.
pub fn forget(me: Locked, home: Slot, signals: SignalSet) {
    drop(me, home.row().shared(), signals);
    for slot in threads_of(me.quiet(), home) {
        drop(me, slot.row().pending(), signals);
    }
}
#[inline(always)]
pub fn change(me: Locked, signals: &Word<SignalSet>, next: SignalSet) {
    if signals.get() != next {
        me.set(signals, next);
    }
}
#[inline(always)]
pub fn drop(me: Locked, waiting: &Word<SignalSet>, signals: SignalSet) {
    let before = waiting.get();
    if !before.within(signals).is_empty() {
        me.set(waiting, before.without(signals));
    }
}
/// Send a signal to one thread, for which no other of its process takes it.
pub fn send_to_thread(me: Locked, slot: Slot, signal: Signal) {
    let row = slot.row();
    replaces(me, row.home().get(), signal);
    send_to(me, slot, signal, row.pending());
}
/// Send a signal through one thread, to be kept in `keeps` if it cannot be handled now.
fn send_to(me: Locked, slot: Slot, signal: Signal, keeps: &Word<SignalSet>) {
    let row = slot.row();
    let home = row.home().get();
    let process = home.row();
    let caught = process.caught().get().has(signal);
    let blocked = row.blocked().get().has(signal) && signal != Signal::KILL;
    let dropped = is_discarded(process, signal) || process.ignored().get().has(signal);
    if dropped && !blocked {
        return;
    }
    me.wake(slot);
    // Only SIGKILL acts on a process that is stopped. All else waits until it goes on.
    let acts = !caught && !blocked && row.critical().is(0) && process.stopped().is(None);
    let ends = signal == Signal::KILL || acts && !STOPS.has(signal);
    // While the threads leave for the next program, only what is for one of them comes here. As on Linux it goes with that thread,
    // unless it ends them all. It can't wait: the row of the first thread is that of the next program.
    if !process.after().is(Job::None) && !ends {
        return;
    }
    if ends || acts {
        return act(me, home, signal);
    }
    keep(me, keeps, signal);
    // A process changes its own mask without the lock, and then looks at what waits. One of us sees the other.
    me.confirm(keeps);
    if !core::ptr::eq(keeps, process.shared()) {
        return settle(me, row);
    }
    // Any thread may have let it in just now. While all hold it back, one may still wait for it, as in `sigwait`.
    settle_all(me, home);
    if row.blocked().load().has(signal) {
        wake_threads(me, home);
    }
}
/// The signal waits from now on. As on Linux, one that waits already is nothing new.
fn keep(me: Locked, waiting: &Word<SignalSet>, signal: Signal) {
    let before = waiting.get();
    me.set(waiting, before.and(SignalSet::of(signal)));
    if !before.has(signal) {
        signal_files::tell_sent(me, signal);
    }
}
/// A thread takes these signals no more. As on Linux: what waits for the process is then for another thread, which may sleep.
pub fn pass_on(me: Locked, home: Slot, signals: SignalSet) {
    if !home.row().shared().get().within(signals).is_empty() {
        wake_threads(me, home);
    }
}
/// What the system does with a signal that nobody handles.
fn act(me: Locked, home: Slot, signal: Signal) {
    if is_spared(home) {
        return;
    }
    if STOPS.has(signal) {
        stop(me, home, signal);
    } else {
        kill(me, home, signal);
    }
}
/// A signal ends the whole process. The first one counts, and after it only SIGKILL still says something else.
pub fn kill(me: Locked, home: Slot, signal: Signal) {
    let row = home.row();
    // Its first thread may be the last that leaves for the next program. Then that one must not begin.
    let goes_on = !row.after().is(Job::None);
    if !row.threads().is(0) || row.first_left().is(Left::FirstThread) || goes_on {
        dismiss(me, home, Status::ended_by(signal), Reason::Signal(signal));
        return finish_when_left(me, home);
    }
    if row.kill().is(None) || signal == Signal::KILL {
        me.set(row.kill(), Some(Reason::Signal(signal)));
    }
}
/// What waits may have no handler now, or a thread may hold it back no more. Then it does here what it does by itself.
pub fn settle(me: Locked, row: &Process) {
    let home = row.home().get();
    let process = home.row();
    // What waits now is for the next program, which has a mask of its own.
    if !process.after().is(Job::None) || row.critical().get() > 0 {
        return;
    }
    let held_back = row.blocked().load().and(process.caught().get());
    // As on Linux, a thread takes what was sent to itself before what was sent to its process.
    settle_those(me, home, row.pending(), held_back);
    settle_those(me, home, process.shared(), held_back);
}
/// The same for each thread of a process, until one of them ends it.
pub fn settle_all(me: Locked, home: Slot) {
    for slot in threads_of(me.quiet(), home) {
        settle(me, slot.row());
        // Threads that have not begun are gone then.
        if is_over(home.row()) {
            return;
        }
    }
}
/// Whether the process is ending or has ended, so that nothing more happens to it.
#[inline(never)]
fn is_over(row: &Process) -> bool {
    let is_told = row.kill().get().is_some() || row.exit().get().is_some();
    is_told || row.state().is(ProcessState::Zombie) || row.state().is(ProcessState::Free)
}
/// One after the other, as Linux does. A stop holds: what is left waits until the process goes on.
#[inline(always)]
fn settle_those(me: Locked, home: Slot, waiting: &Word<SignalSet>, held_back: SignalSet) {
    let process = home.row();
    if is_over(process) {
        return;
    }
    let without_effect = process.ignored().get().and(DISCARDED);
    drop(me, waiting, without_effect.without(held_back));
    for _ in 0..u32::BITS {
        if is_over(process) || !process.stopped().is(None) {
            return;
        }
        let Some(signal) = taken_first(waiting.get().without(held_back)) else {
            return;
        };
        drop(me, waiting, SignalSet::of(signal));
        act(me, home, signal);
    }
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
    // As on Linux, nothing stops a program any more that a signal has told to end.
    if !row.kill().is(None) {
        return;
    }
    // Nobody could continue it, so only SIGSTOP itself does it.
    if signal != Signal::STOP && is_orphaned(me.quiet(), Group::of(row), None) {
        return;
    }
    // As on Linux, a call that sleeps is over with this. When its program goes on, handlers come first, and then the call again.
    me.set(row.stops(), row.stops().get().wrapping_add(1));
    me.set(row.stopped(), Some(signal));
    me.add(global::stopped(), 1);
    for thread in threads_of(me.quiet(), home) {
        end_call(me, thread);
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
// Inlined into `stop`, the walk over the threads would no longer be inlined itself, and would need a stack in memory.
#[inline(never)]
pub fn stands_still(me: Locked, home: Slot) {
    let row = home.row();
    let Some(signal) = row.stopped().get() else {
        return;
    };
    // Of one that ends meanwhile, the parent hears only that.
    if !row.news().is(ChildNews::Stopping) || is_over(row) {
        return;
    }
    if !threads_of(me.quiet(), home).any(|slot| slot.row().active().load()) {
        tell_parent(me, row, ChildNews::Stopped, signal);
    }
}
/// SIGCONT continues a process even if it blocks or ignores the signal.
fn resume(me: Locked, home: Slot) {
    let row = home.row();
    if !release(me, row) {
        return;
    }
    wake_threads(me, home);
    tell_parent(me, row, ChildNews::Continued, Signal::CONT);
    settle_all(me, home);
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
    // As on Linux, one that ignores the signal isn't sent it, so it doesn't find it waiting when it blocks it too.
    if above.no_child_stop().get() || above.ignored().get().has(Signal::CHLD) {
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
