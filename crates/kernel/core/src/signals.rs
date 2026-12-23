//! What a signal does to a process, as far as the end of another one can send it: SIGCHLD to a parent, and SIGHUP and SIGCONT
//! to stopped groups that nobody looks after any more. Everything here runs with the lock held.
use crate::ends::{dismiss, finish_when_left};
use abi::layout::{child_status, global, job, kernel, news, over, proc, signal, state};
use ground::lock::Locked;
use ground::rows::*;
use ground::table::*;

const NONE: i32 = kernel::NONE;
pub const fn bit_of(signal: i32) -> i32 {
    1 << signal
}
const STOPS: i32 =
    bit_of(signal::STOP) | bit_of(signal::TSTP) | bit_of(signal::TTIN) | bit_of(signal::TTOU);
/// Signals without effect unless handled.
const DISCARDED: i32 = bit_of(signal::CHLD)
    | bit_of(signal::CONT)
    | bit_of(signal::URG)
    | bit_of(signal::WINCH)
    | bit_of(signal::CANCEL);
/// Mistakes of the program itself.
const FAULTS: i32 = bit_of(signal::ILL)
    | bit_of(signal::TRAP)
    | bit_of(signal::BUS)
    | bit_of(signal::FPE)
    | bit_of(signal::SEGV)
    | bit_of(signal::SYS);
/// Of several signals that would end a process, the one it takes first, as on Linux.
fn taken_first(mask: i32) -> i32 {
    let kill = mask & bit_of(signal::KILL);
    let faults = mask & FAULTS;
    let first = if kill != 0 { kill } else { faults };
    (if first != 0 { first } else { mask }).trailing_zeros() as i32
}
/// How a process ends that a signal ended.
#[inline(always)]
pub fn signaled(signal: i32) -> i32 {
    signal
}

/// The thread after `slot` in its process, or `NONE`. The first is the row of the process itself.
#[inline(always)]
pub fn next_thread(slot: i32) -> i32 {
    get(process_row(slot) + proc::NEXT_THREAD) - 1
}
pub fn wake_threads(me: Locked, home: i32) {
    let mut slot = home;
    while slot != NONE {
        me.wake(slot);
        slot = next_thread(slot);
    }
}

/// A fatal signal only marks the process. Its own Worker ends it at the next check.
pub fn send(me: Locked, home: i32, signal: i32) {
    let row = process_row(home);
    if get(row + proc::STATE) == state::ZOMBIE {
        return;
    }
    let bit = bit_of(signal);
    replaces(me, home, signal);
    // As on Linux: the first thread takes it unless it blocks it, and then any other. If all do, it waits for one.
    let mut taker = home;
    let mut slot = home;
    while slot != NONE {
        if get(process_row(slot) + proc::BLOCKED) & bit == 0 {
            taker = slot;
            break;
        }
        slot = next_thread(slot);
    }
    let is_alone = get(row + proc::THREADS) == 0 && get(row + proc::FIRST_LEFT) == 0;
    send_to(
        me,
        taker,
        signal,
        row + if is_alone {
            proc::PENDING
        } else {
            proc::SHARED
        },
    );
}
/// Going on takes back what would stop a process, and the other way round. Going on works even if the signal is blocked.
fn replaces(me: Locked, home: i32, signal: i32) {
    if bit_of(signal) & STOPS != 0 {
        forget(me, home, bit_of(signal::CONT));
    }
    if signal != signal::CONT {
        return;
    }
    forget(me, home, STOPS);
    resume(me, home);
}
fn forget(me: Locked, home: i32, signals: i32) {
    drop(me, process_row(home) + proc::SHARED, signals);
    let mut slot = home;
    while slot != NONE {
        drop(me, process_row(slot) + proc::PENDING, signals);
        slot = next_thread(slot);
    }
}
#[inline(always)]
fn drop(me: Locked, at: At, signals: i32) {
    let pending = get(at);
    if pending & signals != 0 {
        me.set(at, pending & !signals);
    }
}
/// Send a signal through one thread, to be kept in `pending` if it cannot be handled now.
fn send_to(me: Locked, slot: i32, signal: i32, pending: At) {
    let row = process_row(slot);
    let first = get(row + proc::HOME);
    let home = process_row(first);
    let bit = bit_of(signal);
    let caught = get(home + proc::CAUGHT) & bit != 0;
    let blocked = get(row + proc::BLOCKED) & bit != 0 && signal != signal::KILL;
    let without_effect = if caught { 0 } else { DISCARDED };
    let dropped = (get(home + proc::IGNORED) | without_effect) & bit != 0;
    if dropped && !blocked {
        return;
    }
    me.wake(slot);
    let acts = !caught && !blocked && get(row + proc::CRITICAL) == 0;
    if signal == signal::KILL || acts {
        return act(me, first, bit);
    }
    me.set(pending, get(pending) | bit);
    // A process changes its own mask without the lock, and then looks at what waits. One of us sees the other.
    or(pending, 0);
    if pending != home + proc::SHARED {
        return settle(me, row);
    }
    // Any thread may have let it in just now. While all hold it back, one may still wait for it, as in `sigwait`.
    let mut thread = first;
    while thread != NONE {
        settle(me, process_row(thread));
        thread = next_thread(thread);
    }
    if load(row + proc::BLOCKED) & bit != 0 {
        wake_threads(me, first);
    }
}
/// What the system does with signals that nobody handles.
fn act(me: Locked, home: i32, signals: i32) {
    if is_spared(home) {
        return;
    }
    if signals & !STOPS != 0 {
        kill(me, home, taken_first(signals & !STOPS));
    } else if signals != 0 {
        stop(me, home, signals.trailing_zeros() as i32);
    }
}
/// A signal ends the whole process. The first one counts, and of those that find it stopped the one it would take first.
fn kill(me: Locked, home: i32, signal: i32) {
    let row = process_row(home);
    if get(row + proc::THREADS) != 0 || get(row + proc::FIRST_LEFT) != 0 {
        dismiss(me, home, signaled(signal), signal);
        return finish_when_left(me, home);
    }
    let first = get(row + proc::KILL);
    if first == 0 || comes_first(row, first, signal) {
        me.set(row + proc::KILL, signal);
    }
}
pub fn comes_first(row: At, first: i32, signal: i32) -> bool {
    signal == signal::KILL
        || get(row + proc::STOPPED) != 0 && taken_first(bit_of(first) | bit_of(signal)) == signal
}
/// A pending signal may now be fatal.
fn settle(me: Locked, row: At) {
    let first = get(row + proc::HOME);
    let home = process_row(first);
    let open = !load(row + proc::BLOCKED) & !get(home + proc::CAUGHT);
    let free = (get(row + proc::PENDING) | get(home + proc::SHARED)) & open;
    if free == 0 || get(row + proc::CRITICAL) > 0 {
        return;
    }
    me.set(row + proc::PENDING, get(row + proc::PENDING) & !free);
    drop(me, home + proc::SHARED, free);
    act(me, first, free & !get(home + proc::IGNORED) & !DISCARDED);
}
/// What nobody handles does nothing to process number 1, not even SIGKILL. That ends with the system.
fn is_spared(home: i32) -> bool {
    get(global::FIRST) == home + 1 && get(global::OVER) == over::NO
}

// Stopping and going on

/// The default action of a stop signal. The program itself stops at its next check, and its waits stay where they are. No
/// terminal waits for it, see `can_leave`.
fn stop(me: Locked, home: i32, signal: i32) {
    let row = process_row(home);
    if get(row + proc::STOPPED) != 0 {
        return;
    }
    // Its threads are leaving. Nothing stops that, but the program that follows, if one does.
    if get(row + proc::EXIT) != 0 {
        if get(row + proc::AFTER) != job::NONE {
            me.set(row + proc::SHARED, get(row + proc::SHARED) | bit_of(signal));
        }
        return;
    }
    // Nobody could continue it, so only SIGSTOP itself does it.
    if signal != signal::STOP && is_orphaned(get(row + proc::GROUP), get(row + proc::SESSION), NONE)
    {
        return;
    }
    me.set(row + proc::STOPPED, signal);
    me.add(global::STOPPED, 1);
    tell_parent(me, row, news::STOPPED, signal);
}
/// SIGCONT continues a process even if it blocks or ignores the signal.
fn resume(me: Locked, slot: i32) {
    let row = process_row(slot);
    if !release(me, row) {
        return;
    }
    wake_threads(me, slot);
    tell_parent(me, row, news::CONTINUED, signal::CONT);
}
/// It is no longer stopped, because it goes on or because it is over.
pub fn release(me: Locked, row: At) -> bool {
    if get(row + proc::STOPPED) == 0 {
        return false;
    }
    me.set(row + proc::STOPPED, 0);
    me.add(global::STOPPED, -1);
    true
}
/// `waitid` finds it, and a signal says so.
fn tell_parent(me: Locked, row: At, news: i32, signal: i32) {
    me.set(row + proc::NEWS, news);
    me.set(row + proc::NEWS_SIGNAL, signal);
    let parent = get(row + proc::PARENT);
    if parent == NONE {
        return;
    }
    let to = process_row(parent);
    wake_threads(me, parent);
    if get(to + proc::NO_CHILD_STOP) != 0 {
        return;
    }
    me.set(to + proc::CHILD_PID, get(row + proc::PID));
    me.set(
        to + proc::CHILD_STATUS,
        if news == news::STOPPED {
            stopped_by(signal)
        } else {
            child_status::CONTINUED
        },
    );
    send(me, parent, signal::CHLD);
}
/// The status of a child that this signal has stopped.
#[inline(always)]
pub fn stopped_by(signal: i32) -> i32 {
    signal << 8 | child_status::STOPPED
}

// Groups

#[inline(always)]
pub fn proc_high() -> i32 {
    get(global::PROC_HIGH)
}
fn is_alive(row: At) -> bool {
    let state = get(row + proc::STATE);
    state == state::RUNNING || state == state::READY
}
/// Whether no member's parent is in the same session but another group: then no shell there looks after the group.
fn is_orphaned(group: i32, session: i32, without: i32) -> bool {
    (0..proc_high()).all(|slot| !is_looked_after(slot, group, session, without))
}
fn is_looked_after(slot: i32, group: i32, session: i32, without: i32) -> bool {
    let row = process_row(slot);
    if slot == without || !is_alive(row) || get(row + proc::GROUP) != group {
        return false;
    }
    let parent = get(row + proc::PARENT);
    let above = process_row(parent);
    // As on Linux: process number 1 looks after nobody's jobs.
    if parent == NONE || parent == without || !is_alive(above) || get(global::FIRST) == parent + 1 {
        return false;
    }
    get(above + proc::SESSION) == session && get(above + proc::GROUP) != group
}
fn has_stopped(group: i32) -> bool {
    (0..proc_high())
        .map(|slot| process_row(slot))
        .any(|row| get(row + proc::GROUP) == group && get(row + proc::STOPPED) != 0)
}
/// `slot` ends. Groups that it looked after, or that it was the last link of, may hold stopped processes that nobody would
/// continue. A group that comes twice has nobody stopped the second time.
pub fn leave_groups(me: Locked, slot: i32) {
    if get(global::STOPPED) == 0 {
        return;
    }
    let row = process_row(slot);
    let session = get(row + proc::SESSION);
    let own = get(row + proc::GROUP);
    let parent = get(row + proc::PARENT);
    let above = process_row(parent);
    if parent != NONE && get(above + proc::SESSION) == session && get(above + proc::GROUP) != own {
        let_go(me, own, session, slot);
    }
    for child in 0..proc_high() {
        let at = process_row(child);
        if is_alive(at)
            && get(at + proc::PARENT) == slot
            && get(at + proc::SESSION) == session
            && get(at + proc::GROUP) != own
        {
            let_go(me, get(at + proc::GROUP), session, slot);
        }
    }
}
fn let_go(me: Locked, group: i32, session: i32, without: i32) {
    if !has_stopped(group) || !is_orphaned(group, session, without) {
        return;
    }
    signal_group(me, group, signal::HUP, without);
    signal_group(me, group, signal::CONT, without);
}
fn signal_group(me: Locked, group: i32, signal: i32, without: i32) {
    for slot in 0..proc_high() {
        let row = process_row(slot);
        let is_process = get(row + proc::STATE) != state::FREE && get(row + proc::HOME) == slot;
        if slot != without && is_process && get(row + proc::GROUP) == group {
            send(me, slot, signal);
        }
    }
}
