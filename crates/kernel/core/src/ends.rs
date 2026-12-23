//! `exit` and `wait`: a thread leaves, its process ends with the last one, and the parent collects it.
use crate::calls::{Caller, FD_BYTES, is_called, is_stored};
use crate::files::{Dropped, FILE_HINT, is_leaving, is_watched};
use crate::pipes::{can_close, close_end};
use crate::signals::*;
use abi::Answer;
use abi::layout::{
    child_status, file, file_kind, futex, global, handle, job, kernel, kernel_errno as errno,
    memory, memory_state, news, over, proc, signal, state, store, terminal, wait_event, wait_for,
};
use ground::at;
use ground::lock::{Held, Locked};
use ground::rows::*;
use ground::table::*;
use ground::undo::Notes;

const NONE: i32 = kernel::NONE;
const WORD: u32 = 4;
const MEMORIES: At = kernel::MEMORY_BASE as u32 * WORD;
const ALL_SIGNALS: i32 = -1;

/// The program of a thread is over. With `THREAD_OVER` only the thread is, or else its whole process. `NOT_HERE` when
/// something in it is for TypeScript, and then nothing has changed.
#[unsafe(no_mangle)]
pub extern "C" fn end(caller: u32, status: i32) -> Answer {
    let me = Caller::of(caller);
    let Some(held) = Held::take(me.worker) else {
        return Answer::BUSY;
    };
    if !can_leave(me) {
        held.give_up();
        return Answer::NOT_HERE;
    }
    leave(held.changes(), me.slot, status);
    held.finish();
    Answer::DONE
}

// What may end with it. All of that is asked before the first change, because nothing may fail after it.

/// What this module does not do yet: another program that follows, a Worker that was told to stop and may still write, the end of
/// a terminal's session, a write to a terminal that was cut off, and open files of kinds that JavaScript looks after.
#[inline(always)]
fn can_leave(me: Caller) -> bool {
    let is_plain = get(me.process + proc::AFTER) == job::NONE
        && get(me.process + proc::HELD_BY) == 0
        && get(me.thread + proc::HELD_BY) == 0;
    let leads = get(me.process + proc::SESSION) == get(me.process + proc::PID)
        && get(me.process + proc::TERMINAL) != 0;
    if !is_plain || leads || get(global::LOCKS) != 0 || is_watched() || is_anybody_writing() {
        return false;
    }
    can_drop(get(me.thread + proc::USES))
        && can_drop(get(me.thread + proc::USES_TOO))
        && can_close_all(me.process)
        && can_others_end(me)
}
/// A terminal goes on with others when its writer stops or leaves.
#[inline(always)]
fn is_anybody_writing() -> bool {
    (0..kernel::MAX_TERMINALS).any(|number| get(terminal_row(number) + terminal::WRITER) != 0)
}
fn can_close_all(process: At) -> bool {
    let mut can = can_drop(get(process + proc::CWD)) && can_drop(get(process + proc::PROGRAM));
    for fd in 0..get(process + proc::FD_HIGH) as u32 {
        can = can && can_drop(get(process + proc::FDS + fd * FD_BYTES) & kernel::FD_FILE);
    }
    can
}
/// The end of a process sends SIGHUP to stopped groups that nobody looks after any more, and the end of number 1 sends SIGKILL
/// to everybody. Most only hear of it. But one whose first thread has left, and whose others have not begun, ends right here.
#[inline(always)]
fn can_others_end(me: Caller) -> bool {
    if get(global::STOPPED) == 0 && get(global::FIRST) != get(me.thread + proc::HOME) + 1 {
        return true;
    }
    for slot in 0..proc_high() {
        let row = process_row(slot);
        if get(row + proc::STATE) != state::FREE
            && get(row + proc::FIRST_LEFT) != 0
            && !can_close_all(row)
        {
            return false;
        }
    }
    true
}
/// Whether an open file, as its number plus one, can close here, whoever else has it. 0 is none.
#[inline(always)]
pub fn can_drop(file: i32) -> bool {
    if file == 0 {
        return true;
    }
    let row = file_row(file - 1);
    let kind = get(row + file::KIND);
    let object = get(row + file::TARGET);
    if get(row + file::WATCHES) != 0 {
        return false;
    }
    if kind == file_kind::PIPE_READ || kind == file_kind::PIPE_WRITE {
        return can_close(object);
    }
    if !is_stored(kind) {
        return kind == file_kind::TERMINAL;
    }
    let from = handle_row(object);
    let ino = get(from + handle::INODE);
    ino < store::COMPUTED && get(from + handle::FLOCK) == 0 && !is_leaving(inode_row(ino))
}
/// One less has an open file. The last one closes it.
#[inline(never)]
pub fn drop_file(me: Locked, number: i32) {
    let row = file_row(number);
    let kind = get(row + file::KIND);
    if is_stored(kind) {
        return drop_stored(me, number);
    }
    me.add(row + file::REFS, -1);
    if get(row + file::REFS) != 0 {
        return;
    }
    me.set(row + file::KIND, file_kind::FREE);
    put(FILE_HINT, number);
    if kind == file_kind::PIPE_READ || kind == file_kind::PIPE_WRITE {
        close_end(me, get(row + file::TARGET), kind);
    }
}
/// As `close` does it. The words written down before it stay so.
#[inline(always)]
fn drop_stored(_: Locked, number: i32) {
    let dropped = Dropped::of(number + 1);
    let mut notes = Notes::so_far();
    dropped.note(&mut notes);
    notes.mark();
    dropped.go();
}

// Leaving

/// The process is over when its last thread has left, so nobody runs in its memory any more.
fn leave(me: Locked, slot: i32, status: i32) {
    let row = process_row(slot);
    let home = get(row + proc::HOME);
    let process = process_row(home);
    for field in [proc::USES, proc::USES_TOO] {
        let file = get(row + field);
        if file != 0 {
            me.set(row + field, 0);
            drop_file(me, file - 1);
        }
    }
    let is_over = slot == home && get(row + proc::THREADS) == 0;
    if is_over {
        return finish(me, home, status);
    }
    if status != kernel::THREAD_OVER {
        dismiss(me, home, status, kernel::LEAVING);
    }
    stop_waiting(me, row);
    me.set(row + proc::ACTIVE, 0);
    if slot == home {
        leave_first(me, row, status);
    } else {
        drop_thread(me, slot);
    }
    // A `fork` may be waiting until this one runs no more.
    if get(process + proc::STILL) != 0 {
        wake_threads(me, home);
    }
    finish_when_left(me, home);
}
/// Whoever takes the last thread away ends the process.
pub fn finish_when_left(me: Locked, home: i32) {
    let row = process_row(home);
    if get(row + proc::THREADS) == 0 && get(row + proc::FIRST_LEFT) != 0 {
        finish(me, home, 0);
    }
}
/// Nobody runs the program of this process any more. If this Worker is ended before it is through, whoever buries it goes on from here.
fn finish(me: Locked, home: i32, status: i32) {
    let row = process_row(home);
    let told = get(row + proc::EXIT);
    me.set(row + proc::WORKER, me.worker as i32);
    end_process(me, home, if told != 0 { told - 1 } else { status });
}
/// The row stays, because it is also the one of the process.
fn leave_first(me: Locked, row: At, status: i32) {
    me.set(row + proc::FIRST_LEFT, 1);
    me.set(row + proc::WORKER, NONE);
    if status == kernel::THREAD_OVER {
        me.set(row + proc::THREAD, 0);
        me.set(row + proc::BLOCKED, ALL_SIGNALS);
    }
}
fn drop_thread(me: Locked, slot: i32) {
    let row = process_row(slot);
    let home = get(row + proc::HOME);
    let process = process_row(home);
    me.add(process + proc::CPU_PAST, get(row + proc::CPU));
    let mut before = home;
    while next_thread(before) != slot {
        before = next_thread(before);
    }
    me.set(
        process_row(before) + proc::NEXT_THREAD,
        get(row + proc::NEXT_THREAD),
    );
    me.add(process + proc::THREADS, -1);
    unqueue(me, row);
    me.set(row + proc::JOB, job::NONE);
    // Arguments that it reserved for a program, when the process ended first.
    free_blocks(me, slot + 1);
    vacate(me, slot);
}
fn stop_waiting(me: Locked, row: At) {
    let waits = get(row + proc::FUTEX);
    if waits == futex::NONE {
        return;
    }
    if waits == futex::WAITING {
        let waiters = process_row(get(row + proc::HOME)) + proc::WAITERS;
        me.add(waiters, -1);
        // Once more in the one order that all Workers agree on.
        ground::table::store(waiters, get(waiters));
    }
    me.set(row + proc::FUTEX, futex::NONE);
}
/// Tell all threads of a process to leave. The first reason counts. A signal still ends a process that was to run another
/// program, and one that is stopped takes the signals in their own order.
pub fn dismiss(me: Locked, home: i32, status: i32, why: i32) {
    let row = process_row(home);
    let counts = is_reason(row, why);
    if counts {
        me.set(row + proc::EXIT, status + 1);
    }
    if counts && why != kernel::LEAVING {
        me.set(row + proc::AFTER, job::NONE);
    }
    let mut slot = home;
    while slot != NONE {
        let next = next_thread(slot);
        let at = process_row(slot);
        // Nobody has begun to run it.
        if slot != home && get(at + proc::STATE) == state::READY {
            drop_thread(me, slot);
            slot = next;
            continue;
        }
        let before = get(at + proc::KILL);
        if before == 0 || counts && before != kernel::LEAVING {
            me.set(at + proc::KILL, why);
        }
        me.wake(slot);
        slot = next;
    }
}
fn is_reason(row: At, why: i32) -> bool {
    const SIGNAL: i32 = 127;
    let before = get(row + proc::EXIT);
    if before == 0 {
        return true;
    }
    if why == kernel::LEAVING {
        return false;
    }
    if get(row + proc::AFTER) != job::NONE {
        return true;
    }
    let first = (before - 1) & SIGNAL;
    first != 0 && get(row + proc::STOPPED) != 0 && comes_first(row, first, why)
}

// The end of a process

/// Each step leaves whole tables and is over with its savepoint, so that the list of what to undo stays short.
fn end_process(me: Locked, slot: i32, status: i32) {
    let row = process_row(slot);
    unqueue(me, row);
    for fd in 0..get(row + proc::FD_HIGH) as u32 {
        close_field(me, row + proc::FDS + fd * FD_BYTES);
    }
    close_field(me, row + proc::CWD);
    close_field(me, row + proc::PROGRAM);
    me.set(row + proc::JOB, job::NONE);
    free_memory(me, row);
    // Blocks for a job, or reserved for one that was never handed over.
    free_blocks(me, slot + 1);
    me.savepoint();
    me.set(row + proc::STATUS, status);
    leave_groups(me, slot);
    release(me, row);
    me.savepoint();
    let heir = heir_of(slot);
    for other in 0..proc_high() {
        let at = process_row(other);
        if get(at + proc::STATE) == state::FREE || get(at + proc::PARENT) != slot {
            continue;
        }
        me.set(at + proc::PARENT, if other == heir { NONE } else { heir });
        if get(at + proc::STATE) == state::ZOMBIE {
            tell_parent_of_end(me, other);
        }
        me.savepoint();
    }
    tell_parent_of_end(me, slot);
    if get(global::FIRST) == slot + 1 && get(global::OVER) == over::NO {
        end_system(me, status);
    }
}
/// A field that names an open file, as its number plus one with flags above it.
fn close_field(me: Locked, at: At) {
    let file = get(at) & kernel::FD_FILE;
    if file == 0 {
        return;
    }
    me.set(at, 0);
    drop_file(me, file - 1);
    me.savepoint();
}
fn tell_parent_of_end(me: Locked, slot: i32) {
    let row = process_row(slot);
    let parent = get(row + proc::PARENT);
    if parent == NONE {
        return vacate(me, slot);
    }
    let above = process_row(parent);
    me.set(above + proc::CHILD_PID, get(row + proc::PID));
    me.set(above + proc::CHILD_STATUS, get(row + proc::STATUS));
    me.set(row + proc::WORKER, NONE);
    let is_unwanted = get(above + proc::NO_CHILD_WAIT) != 0
        || get(above + proc::IGNORED) & bit_of(signal::CHLD) != 0;
    if is_unwanted {
        vacate(me, slot);
    } else {
        me.set(row + proc::STATE, state::ZOMBIE);
    }
    send(me, parent, signal::CHLD);
    wake_threads(me, parent);
}
/// Who gets the children of `slot`, which is over: process number 1, if it still runs.
fn heir_of(slot: i32) -> i32 {
    let heir = get(global::FIRST) - 1;
    if heir != slot && get(global::OVER) == over::NO {
        heir
    } else {
        NONE
    }
}
/// Process number 1 has ended, and everybody else ends with it.
fn end_system(me: Locked, status: i32) {
    me.set(global::OVER_STATUS, status);
    // From here on nothing new starts, and whoever is left can be ended by anybody.
    me.set(global::OVER, over::INIT);
    me.wake_system();
    me.savepoint();
    for slot in 0..proc_high() {
        let row = process_row(slot);
        let state = get(row + proc::STATE);
        if state != state::FREE
            && state != state::ZOMBIE
            && get(row + proc::HOME) == slot
            && get(row + proc::IS_PAGE) == 0
        {
            send(me, slot, signal::KILL);
            me.savepoint();
        }
    }
}

/// The process or thread in `row` is about to go, and waits for a Worker no more.
fn unqueue(me: Locked, row: At) {
    if get(row + proc::STATE) == state::READY {
        me.add(global::QUEUED, -1);
    }
}
fn free_memory(me: Locked, row: At) {
    let number = get(row + proc::MEMORY) - 1;
    if number != NONE {
        me.set(
            MEMORIES + number as u32 * memory::WORDS + memory::STATE,
            memory_state::FREE,
        );
        me.set(row + proc::MEMORY, 0);
    }
}
fn free_blocks(me: Locked, tag: i32) {
    let mut count = 0;
    for block in 0..at::blocks() as i32 {
        if get(block_row(block)) == tag {
            me.set(block_row(block), 0);
            count += 1;
        }
    }
    if count > 0 {
        me.add(global::BLOCKS, -count);
    }
}
/// Nobody has this row any more.
fn vacate(me: Locked, slot: i32) {
    me.set(process_row(slot) + proc::STATE, state::FREE);
    if get(global::OVER) != over::NO {
        me.wake_system();
    }
    let mut high = proc_high();
    if slot + 1 != high {
        return;
    }
    while high > 0 && get(process_row(high - 1) + proc::STATE) == state::FREE {
        high -= 1;
    }
    me.set(global::PROC_HIGH, high);
}

// Waiting for a child

/// What `waitid` may ask for besides the kind of events.
const NO_WAIT: i32 = 1;
const KEEP: i32 = 2;
const EVENTS: u32 = 8;

/// 0 or a negative answer, then the child's number and its status, or zeros when there is none yet. After `NOT_YET`, the
/// second is the wake word to wait for. `how` has the two options above, and from bit 8 on the events.
#[unsafe(no_mangle)]
pub extern "C" fn wait_into(caller: u32, which: i32, id: i32, how: i32) -> At {
    let me = Caller::of(caller);
    let out = me.area().out();
    let Some(held) = Held::take(me.worker) else {
        return says(out, Answer::BUSY, 0, 0);
    };
    if is_called(me) {
        held.give_up();
        return says(out, Answer::NOT_HERE, 0, 0);
    }
    let home = get(me.thread + proc::HOME);
    let group = if id == 0 {
        get(me.process + proc::GROUP)
    } else {
        id
    };
    let events = how >> EVENTS;
    let mut children = 0;
    for other in 0..proc_high() {
        let row = process_row(other);
        let state = get(row + proc::STATE);
        let is_asked = if which == wait_for::PID {
            get(row + proc::PID) == id
        } else {
            which != wait_for::GROUP || get(row + proc::GROUP) == group
        };
        if state == state::FREE || get(row + proc::PARENT) != home || !is_asked {
            continue;
        }
        let is_over = state == state::ZOMBIE;
        // As on Linux: a child that is over counts for nobody who asks only about stopping and going on.
        if is_over && events & wait_event::ENDED == 0 {
            continue;
        }
        children += 1;
        if !is_over && !has_news(row, events) {
            continue;
        }
        let pid = get(row + proc::PID);
        let status = if is_over {
            get(row + proc::STATUS)
        } else {
            news_of(row)
        };
        if how & KEEP == 0 {
            collect(held.changes(), other, me.process, is_over);
        }
        held.finish();
        return says(out, Answer::DONE, pid, status);
    }
    // The end of a child moves the wake word also when nobody has said that they wait. So this word, read while the lock is
    // held, is all there is to it.
    let seen = load(me.thread + proc::WAKE);
    held.finish();
    if children == 0 {
        return says(out, Answer::error(errno::CHILD), 0, 0);
    }
    if how & NO_WAIT != 0 {
        return says(out, Answer::DONE, 0, 0);
    }
    says(out, Answer::NOT_YET, seen, 0)
}
#[inline(always)]
fn says(out: At, answer: Answer, first: i32, second: i32) -> At {
    put(out, answer.0);
    put(out + WORD, first);
    put(out + 2 * WORD, second);
    out
}
/// Whether a child has stopped or gone on since its parent was last told.
#[inline(always)]
fn has_news(row: At, events: i32) -> bool {
    let news = get(row + proc::NEWS);
    let asked = if news == news::STOPPED {
        wait_event::STOPPED
    } else {
        wait_event::CONTINUED
    };
    news != news::NONE && events & asked != 0
}
#[inline(always)]
fn news_of(row: At) -> i32 {
    if get(row + proc::NEWS) == news::STOPPED {
        stopped_by(get(row + proc::NEWS_SIGNAL))
    } else {
        child_status::CONTINUED
    }
}
/// The parent has been told.
#[inline(always)]
fn collect(me: Locked, child: i32, parent: At, is_over: bool) {
    let row = process_row(child);
    if !is_over {
        return me.set(row + proc::NEWS, news::NONE);
    }
    let time = get(row + proc::CPU_PAST) + get(row + proc::CPU) + get(row + proc::CPU_CHILDREN);
    me.add(parent + proc::CPU_CHILDREN, time);
    vacate(me, child);
}
