//! `fork`: a row for the child, with what it has from its parent. Its memory and its instance are JavaScript's to copy.
use crate::calls::{Caller, FD_BYTES};
use crate::signals::proc_high;
use abi::Answer;
use abi::layout::{
    command, file, global, kept_rows, kernel, kernel_errno as errno, over, proc, state, terminal,
};
use ground::at;
use ground::lock::{Held, Locked};
use ground::rows::*;
use ground::table::*;

const NONE: i32 = kernel::NONE;
const WORD: u32 = 4;
const COMMANDS: At = kernel::COMMAND_BASE as u32 * WORD;
/// The child's row, or a negative errno. It runs in the caller's own Worker until JavaScript moves it. `now` is when it begins.
#[unsafe(no_mangle)]
pub extern "C" fn fork(caller: u32, now: f64) -> Answer {
    let me = Caller::of(caller);
    let Some(held) = Held::take(me.worker) else {
        return Answer::BUSY;
    };
    let slot = make_child(held.changes(), me, now);
    if slot < 0 {
        held.give_up();
    } else {
        held.finish();
    }
    Answer(slot)
}
#[inline(always)]
fn make_child(me: Locked, caller: Caller, now: f64) -> i32 {
    let (own, from) = (caller.thread, caller.process);
    let parent = get(own + proc::HOME);
    let slot = free_slot(get(from + proc::IS_PAGE) != 0);
    // Whoever is told to end gets no child any more, as on Linux. A child would outlive the signal that was for its parent.
    if slot == NONE || get(own + proc::KILL) != 0 || is_at_limit() {
        return -errno::AGAIN;
    }
    // Nobody reads a free row until its state changes, so only that is written down for an undo.
    let row = process_row(slot);
    let pid = new_pid(me);
    clear(row + WORD, row + proc::WAKE);
    clear(
        row + proc::WAKE + WORD,
        row + proc::FDS + get(row + proc::FD_HIGH) as u32 * FD_BYTES,
    );
    put(row + proc::PID, pid);
    put(row + proc::PARENT, parent);
    put(row + proc::GROUP, get(from + proc::GROUP));
    put(row + proc::HOME, slot);
    put(row + proc::THREAD, kernel::MAIN_THREAD);
    put(row + proc::WORKER, get(own + proc::WORKER));
    // The thread that called is the first one of the child, and libc names it so. But its locks still know it by the number
    // that it had, so no other thread of the child gets that.
    copy_fields(from, row);
    put(row + proc::BLOCKED, get(own + proc::BLOCKED));
    put(row + proc::CRITICAL, get(own + proc::CRITICAL));
    me.set(row + proc::STATE, state::RUNNING);
    if slot >= proc_high() {
        me.set(global::PROC_HIGH, slot + 1);
    }
    let directory = get(from + proc::CWD);
    put(row + proc::CWD, directory);
    refer(me, directory);
    let high = get(from + proc::FD_HIGH);
    put(row + proc::FD_HIGH, high);
    for fd in 0..high as u32 {
        let word = get(from + proc::FDS + fd * FD_BYTES);
        if word != 0 {
            put(row + proc::FDS + fd * FD_BYTES, word);
            refer(me, word & kernel::FD_FILE);
        }
    }
    be_born(parent, slot, now);
    slot
}
/// What a child has from the process that it is a child of. All other fields begin as zero, or are set in `make_child`.
#[inline(always)]
fn copy_fields(from: At, to: At) {
    macro_rules! copy {
        ($($field:ident)+) => { $(put(to + proc::$field, get(from + proc::$field));)+ };
    }
    copy! {
        UMASK LAST_THREAD CAUGHT IGNORED NO_CHILD_WAIT NO_CHILD_STOP SESSION TERMINAL FILE_LIMIT FILE_LIMIT_HARD UID GID GATEWAY PAGES
    }
}
/// One more has an open file, as its number plus one, or 0 for none.
#[inline(always)]
fn refer(me: Locked, file: i32) {
    if file != 0 {
        me.add(file_row(file - 1) + file::REFS, 1);
    }
}

#[inline(always)]
fn free_slot(is_for_page: bool) -> i32 {
    let end = at::processes() as i32 - if is_for_page { 0 } else { kept_rows::PROCS };
    let is_free = |slot: &i32| {
        let row = process_row(*slot);
        get(row + proc::STATE) == state::FREE && get(row + proc::HELD_BY) == 0
    };
    (0..end).find(is_free).unwrap_or(NONE)
}
#[inline(always)]
fn is_at_limit() -> bool {
    if get(global::OVER) != over::NO {
        return true;
    }
    let limit = get(global::PROCESS_LIMIT);
    limit != 0
        && (0..proc_high())
            .filter(|&slot| is_program(process_row(slot)))
            .count() as i32
            >= limit
}
fn is_program(row: At) -> bool {
    let state = get(row + proc::STATE);
    state == state::RUNNING && get(row + proc::WORKER) != 0 || state == state::READY
}

/// As on Linux, the numbers begin again after the last one, and those that a process, a group, a session or a terminal still
/// has are left out.
#[inline(always)]
fn new_pid(me: Locked) -> i32 {
    let next = get(global::NEXT_PID);
    let mut pid = if next == 0 { kernel::FIRST_PID } else { next };
    while get(global::PIDS_AGAIN) != 0 && is_pid_taken(pid) {
        pid = after(pid);
    }
    if pid == kernel::LAST_PID {
        me.set(global::PIDS_AGAIN, 1);
    }
    me.set(global::NEXT_PID, after(pid));
    pid
}
#[inline(always)]
fn after(pid: i32) -> i32 {
    if pid == kernel::LAST_PID {
        kernel::FIRST_PID
    } else {
        pid + 1
    }
}
#[inline(never)]
fn is_pid_taken(pid: i32) -> bool {
    (0..proc_high()).any(|slot| has_number(process_row(slot), pid)) || is_in_foreground(pid)
}
fn has_number(row: At, pid: i32) -> bool {
    // The leader of a session that lost its terminal still ends the group that was in its foreground.
    let is_kept = get(row + proc::PID) == pid
        || get(row + proc::GROUP) == pid
        || get(row + proc::SESSION) == pid
        || get(row + proc::TERMINAL) == -pid;
    is_kept && get(row + proc::STATE) != state::FREE
}
/// A terminal keeps the group in its foreground also when all of that group have ended, until its session names another.
fn is_in_foreground(group: i32) -> bool {
    (0..kernel::MAX_TERMINALS)
        .map(terminal_row)
        .any(|row| get(row + terminal::STATE) != 0 && get(row + terminal::FOREGROUND) == group)
}

/// What `/proc` tells about it: a new process runs what its parent does, until `exec`. Readers take no lock, and the
/// sequence word is odd while the row changes.
#[inline(always)]
fn be_born(parent: i32, slot: i32, now: f64) {
    let row = COMMANDS + slot as u32 * kernel::COMMAND_WORDS as u32 * WORD;
    let from = COMMANDS + parent as u32 * kernel::COMMAND_WORDS as u32 * WORD;
    store(row + command::SEQ, get(row + command::SEQ) | 1);
    put_float(row + command::STARTED, now);
    let text = (get(from + command::PATH_BYTES) + get(from + command::ARGUMENT_BYTES)) as u32;
    let used = command::TEXT + text.next_multiple_of(WORD);
    carry(
        from + command::NAME,
        row + command::NAME,
        used - command::NAME,
    );
    add(row + command::SEQ, 1);
}
