//! `fork`: a row for the child, with what it has from its parent. Its memory and its instance are JavaScript's to copy.
use crate::at;
use crate::calls::{FD_BYTES, SLOT, SLOT_BITS, file_row, process_row};
use crate::layout::{command, file, global, kept_rows, kernel, kernel_errno as errno, over, proc, state, terminal};
use crate::locked::Locked;
use crate::path::NOT_HERE;
use crate::signals::proc_high;
use crate::table::*;

const NONE: i32 = kernel::NONE;
const WORD: u32 = 4;
const COMMANDS: At = kernel::COMMAND_BASE as u32 * WORD;
const TERMINALS: At = kernel::TERMINAL_BASE as u32 * WORD;
/// What a child has from the process that it is a child of. All other fields begin as zero, or are set below.
const FROM_PROCESS: [u32; 14] = [
    proc::UMASK, proc::LAST_THREAD, proc::CAUGHT, proc::IGNORED, proc::NO_CHILD_WAIT, proc::NO_CHILD_STOP, proc::SESSION, proc::TERMINAL, proc::FILE_LIMIT,
    proc::FILE_LIMIT_HARD, proc::UID, proc::GID, proc::GATEWAY, proc::PAGES,
];

/// The child's row, or a negative errno. It runs in the caller's own Worker until JavaScript moves it. `now` is when it begins.
#[unsafe(no_mangle)]
pub extern "C" fn fork(caller: u32, now: f64) -> i32 {
    let Some(me) = Locked::begin(caller >> SLOT_BITS) else {
        return NOT_HERE;
    };
    let slot = make_child(me, (caller & SLOT) as i32, now);
    if slot < 0 {
        me.give_up();
    } else {
        me.finish();
    }
    slot
}
#[inline(always)]
fn make_child(me: Locked, caller: i32, now: f64) -> i32 {
    let own = process_row(caller as u32);
    let parent = get(own + proc::HOME);
    let from = process_row(parent as u32);
    let slot = free_slot(get(from + proc::IS_PAGE) != 0);
    if slot == NONE || is_at_limit() {
        return -errno::AGAIN;
    }
    // Nobody reads a free row until its state changes, so only that is written down for an undo.
    let row = process_row(slot as u32);
    let pid = new_pid(me);
    clear(row + WORD, row + proc::WAKE);
    clear(row + proc::WAKE + WORD, row + proc::FDS + get(row + proc::FD_HIGH) as u32 * FD_BYTES);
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
#[inline(always)]
fn copy_fields(from: At, to: At) {
    macro_rules! each {
        ($($at:literal)+) => { $(put(to + const { FROM_PROCESS[$at] }, get(from + const { FROM_PROCESS[$at] }));)+ };
    }
    each!(0 1 2 3 4 5 6 7 8 9 10 11 12 13);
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
        let row = process_row(*slot as u32);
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
    limit != 0 && (0..proc_high()).filter(|&slot| is_program(process_row(slot as u32))).count() as i32 >= limit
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
    if pid == kernel::LAST_PID { kernel::FIRST_PID } else { pid + 1 }
}
#[inline(never)]
fn is_pid_taken(pid: i32) -> bool {
    (0..proc_high()).any(|slot| has_number(process_row(slot as u32), pid)) || is_in_foreground(pid)
}
fn has_number(row: At, pid: i32) -> bool {
    // The leader of a session that lost its terminal still ends the group that was in its foreground.
    let is_kept = get(row + proc::PID) == pid || get(row + proc::GROUP) == pid || get(row + proc::SESSION) == pid || get(row + proc::TERMINAL) == -pid;
    is_kept && get(row + proc::STATE) != state::FREE
}
/// A terminal keeps the group in its foreground also when all of that group have ended, until its session names another.
fn is_in_foreground(group: i32) -> bool {
    (0..kernel::MAX_TERMINALS as u32).map(|number| TERMINALS + number * terminal::WORDS).any(|row| get(row + terminal::STATE) != 0 && get(row + terminal::FOREGROUND) == group)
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
    carry(from + command::NAME, row + command::NAME, used - command::NAME);
    add(row + command::SEQ, 1);
}
