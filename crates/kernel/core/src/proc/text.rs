//! What the files of `/proc` say, byte by byte as Linux's `fs/proc` prints them.
use super::shapes::{LONG, up_to_zero};
use super::{has_ended, is_seen, load};
use crate::commands::{Name, name_of, steady};
use crate::signals::{rows_in_use, threads_of};
use crate::threads::threads_beside;
use abi::layout::ProcEntry;
use ground::ids::{ProcId, Slot, VolumeId, WorkerId};
use ground::lock::{Locked, Quiet};
use ground::say;
use ground::tables::global;
use ground::tables::processes::{Controls, Pid, Process, Signal};
use ground::text::Text;
use ground::word::Word;

const WASM_PAGE: u64 = 65536;
const MS_PER_SECOND: f64 = 1000.0;
const NS_PER_MS: f64 = 1e6;
pub const TICKS_PER_SECOND: u64 = 100;
/// The tables have units of 0.01 ms.
const UNITS_PER_TICK: u32 = 1000;
/// The major number of a terminal, 136, above the minor one.
const TERMINAL_DEVICE: u32 = 0x8800;
/// Orphans believe that they have this parent on a page without a process number 1.
const NO_PARENT: Pid = Pid(1);

#[inline(always)]
fn ticks(ms: f64) -> u64 {
    // A number below 0 becomes 0.
    (ms / MS_PER_SECOND * TICKS_PER_SECOND as f64) as u64
}
/// When the root of `/proc` was made, in milliseconds on the clock that somebody may set.
#[inline(always)]
fn booted() -> f64 {
    let made = VolumeId::computed().map_or(0, |(_, root)| root.row().modified().get());
    made as f64 / NS_PER_MS
}

// A process, or one of its threads

/// Writes what `entry` says about the process or thread `row`.
#[inline(never)]
pub fn say_process(quiet: Quiet, text: Text, entry: ProcEntry, row: Slot) {
    let home = row.row().home().get();
    match entry {
        ProcEntry::Cmdline => say_arguments(text, home),
        ProcEntry::Comm | ProcEntry::TaskComm => {
            say_name(text, name_of(text.area(), row), false);
            say!(text, "\n");
        }
        ProcEntry::Stat | ProcEntry::TaskStat => {
            say_stat(quiet, text, row, entry == ProcEntry::Stat);
        }
        ProcEntry::Statm => {
            let pages = pages_of(home);
            text.number(pages);
            say!(text, " ");
            text.number(pages);
            say!(text, " 0 0 0 0 0\n");
        }
        ProcEntry::Status | ProcEntry::TaskStatus => say_status(quiet, text, row),
        // Those of the machine, the directories and the links.
        ProcEntry::Top
        | ProcEntry::Own
        | ProcEntry::Cpuinfo
        | ProcEntry::Loadavg
        | ProcEntry::Meminfo
        | ProcEntry::MachineStat
        | ProcEntry::Uptime
        | ProcEntry::Sys
        | ProcEntry::SysKernel
        | ProcEntry::Osrelease
        | ProcEntry::PidMax
        | ProcEntry::Process
        | ProcEntry::Cwd
        | ProcEntry::Exe
        | ProcEntry::Fds
        | ProcEntry::Root
        | ProcEntry::Tasks
        | ProcEntry::Task
        | ProcEntry::Fd => {}
    }
}
/// They go with the memory of the process, so one that has ended has none.
#[inline(never)]
fn say_arguments(text: Text, home: Slot) {
    if has_ended(home) {
        return;
    }
    // It is all that the file says, so a try begins at the start.
    steady(text.area(), home, |command| {
        text.back_to(0);
        text.copy(command.arguments());
    });
}
/// The name up to its first zero. In `status` it stays on its line.
#[inline(always)]
fn say_name(text: Text, name: Name, is_on_a_line: bool) {
    if say_part(text, name.0, is_on_a_line) {
        say_part(text, name.1, is_on_a_line);
    }
}
/// Whether there was no zero in it, so that the name goes on.
#[inline(never)]
fn say_part(text: Text, packed: u64, is_on_a_line: bool) -> bool {
    let name = up_to_zero(packed, LONG);
    let mut left = name;
    while left != 0 {
        match left as u8 {
            b'\\' if is_on_a_line => say!(text, "\\\\"),
            b'\n' if is_on_a_line => say!(text, "\\n"),
            byte => text.byte(byte),
        }
        left >>= u8::BITS;
    }
    name >> (u64::BITS - u8::BITS) != 0
}
/// The size of its memory. One that has ended has none.
#[inline(always)]
fn pages_of(home: Slot) -> u64 {
    if has_ended(home) {
        0
    } else {
        home.row().pages().get() as u64
    }
}
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
enum State {
    Running = b'R',
    Sleeping = b'S',
    Stopped = b'T',
    Zombie = b'Z',
}
/// Whoever runs or waits for its turn is running, as on Linux.
#[inline(always)]
fn state_of(row: &Process) -> State {
    let home = row.home().get();
    let process = home.row();
    if has_ended(home) {
        return State::Zombie;
    }
    if process.stopped().get().is_some() {
        return State::Stopped;
    }
    if row.sleeps() {
        State::Sleeping
    } else {
        State::Running
    }
}
/// As `getppid` says it.
#[inline(always)]
fn parent_of(home: Slot) -> Pid {
    if global::first().is(Some(home)) {
        return Pid(0);
    }
    home.row()
        .parent()
        .get()
        .map_or(NO_PARENT, |parent| parent.row().pid().get())
}

#[inline(always)]
fn say_status(quiet: Quiet, text: Text, row: Slot) {
    let home = row.row().home().get();
    let process = home.row();
    say!(text, "Name:\t");
    say_name(text, name_of(text.area(), row), true);
    say!(text, "\nState:\t");
    match state_of(row.row()) {
        State::Running => say!(text, "R (running)"),
        State::Sleeping => say!(text, "S (sleeping)"),
        State::Stopped => say!(text, "T (stopped)"),
        State::Zombie => say!(text, "Z (zombie)"),
    }
    say!(text, "\nTgid:\t");
    text.signed(process.pid().get().0);
    say!(text, "\nPid:\t");
    text.signed(row.row().pid().get().0);
    say!(text, "\nPPid:\t");
    text.signed(parent_of(home).0);
    say!(text, "\nUid:");
    say_four(text, process.uid().get().0);
    say!(text, "\nGid:");
    say_four(text, process.gid().get().0);
    say!(text, "\nNSpgid:\t");
    text.signed(process.group().get().0);
    say!(text, "\nNSsid:\t");
    text.signed(process.session().get().0);
    say!(text, "\nThreads:\t");
    text.number(threads_beside(quiet, home) as u64 + 1);
    say!(text, "\n");
}
/// The real, effective, saved and file system's one are the same here.
#[inline(never)]
fn say_four(text: Text, id: i32) {
    for _ in 0..4 {
        say!(text, "\t");
        text.signed(id);
    }
}
/// A number of `stat`, and what is between it and the next one.
#[inline(always)]
fn column(text: Text, value: u64) {
    text.number(value);
    say!(text, " ");
}
/// 52 numbers. Where nothing is known Linux prints 0 too. `is_whole` is about all threads, and otherwise it is about one.
#[inline(always)]
fn say_stat(quiet: Quiet, text: Text, row: Slot, is_whole: bool) {
    let home = row.row().home().get();
    let process = home.row();
    let state = state_of(row.row());
    text.signed(row.row().pid().get().0);
    say!(text, " (");
    say_name(text, name_of(text.area(), row), false);
    say!(text, ") ");
    text.byte(state as u8);
    say!(text, " ");
    text.signed(parent_of(home).0);
    say!(text, " ");
    text.signed(process.group().get().0);
    say!(text, " ");
    text.signed(process.session().get().0);
    say!(text, " ");
    if let Controls::Has(terminal) = process.terminal().get() {
        column(text, (TERMINAL_DEVICE + terminal.index()) as u64);
        text.signed(terminal.row().foreground().get().0);
    } else {
        say!(text, "0 -1");
    }
    // Flags and faults.
    say!(text, " 0 0 0 0 0 ");
    // Nothing here tells the time in the kernel from that in the program.
    let ran = if is_whole {
        time_of(quiet, home)
    } else {
        row.row().cpu().get()
    };
    text.number((ran / UNITS_PER_TICK) as u64);
    say!(text, " 0 ");
    text.number((process.cpu_children().get() / UNITS_PER_TICK) as u64);
    // The usual priority.
    say!(text, " 0 20 0 ");
    text.number(threads_beside(quiet, home) as u64 + 1);
    say!(text, " 0 ");
    let started = steady(text.area(), row, |command| command.started().get());
    column(text, ticks(started - global::began().get()));
    let pages = pages_of(home);
    column(text, pages * WASM_PAGE);
    column(text, pages);
    // No limit, and then nine that mean nothing here.
    say!(text, "18446744073709551615 0 0 0 0 0 0 0 0 0 ");
    text.byte(if state == State::Running { b'0' } else { b'1' });
    say!(text, " 0 0 ");
    column(text, Signal::CHLD.number() as u64);
    say!(text, "0 0 0 0 0 0 0 0 0 0 0 0 0 0\n");
}
/// How long all threads of a process have run, also those that have left.
#[inline(always)]
fn time_of(quiet: Quiet, home: Slot) -> u32 {
    threads_of(quiet, home).fold(home.row().cpu_past().get(), |sum, thread| {
        sum.wrapping_add(thread.row().cpu().get())
    })
}

// The machine

/// Writes what `entry` says about the machine. `now` is in milliseconds, as the times of processes are.
#[inline(never)]
pub fn say_machine(me: Locked, text: Text, entry: ProcEntry, now: f64) {
    let up = up_time(now);
    match entry {
        ProcEntry::Cpuinfo => {
            for processor in 0..global::processors() {
                say!(text, "processor\t: ");
                text.number(processor as u64);
                say!(text, "\n\n");
            }
        }
        ProcEntry::Loadavg => {
            count_load(me, now);
            say_load(text, global::load_one());
            say_load(text, global::load_five());
            say_load(text, global::load_fifteen());
            say!(text, "1/");
            text.number(processes(me.quiet()).count() as u64);
            say!(text, " ");
            text.number(last_pid());
            say!(text, "\n");
        }
        ProcEntry::Meminfo => say_memory(text),
        ProcEntry::MachineStat => say_machine_stat(me, text, up),
        ProcEntry::Uptime => {
            say_hundredths(text, ticks(up));
            say!(text, " ");
            say_hundredths(text, idle(me, up, ran_together()));
            say!(text, "\n");
        }
        ProcEntry::Osrelease => say!(text, "6.18.0-waffle\n"),
        ProcEntry::PidMax => {
            text.number(ProcId::PIDS as u64);
            say!(text, "\n");
        }
        // The directories, the link to the caller, and what is about a process.
        ProcEntry::Top
        | ProcEntry::Own
        | ProcEntry::Sys
        | ProcEntry::SysKernel
        | ProcEntry::Process
        | ProcEntry::Cmdline
        | ProcEntry::Comm
        | ProcEntry::Cwd
        | ProcEntry::Exe
        | ProcEntry::Fds
        | ProcEntry::Root
        | ProcEntry::Stat
        | ProcEntry::Statm
        | ProcEntry::Status
        | ProcEntry::Tasks
        | ProcEntry::Task
        | ProcEntry::TaskComm
        | ProcEntry::TaskStat
        | ProcEntry::TaskStatus
        | ProcEntry::Fd => {}
    }
}
#[inline(always)]
fn processes(quiet: Quiet) -> impl Iterator<Item = &'static Process> {
    rows_in_use(quiet)
        .filter(|slot| slot.row().home().is(*slot))
        .filter(|&slot| is_seen(slot))
        .map(Slot::row)
}
/// The number that somebody got last. A process that has been collected still counts.
#[inline(always)]
fn last_pid() -> u64 {
    global::next_pid().get().0.saturating_sub(1) as u64
}
/// How long the system runs. No clock that somebody sets changes that.
#[inline(always)]
fn up_time(now: f64) -> f64 {
    (now - global::began().get()).max(0.0)
}
/// The averages of the load are of now after this. Answers how long the system runs.
#[inline(always)]
pub fn count_load(me: Locked, now: f64) -> f64 {
    let up = up_time(now);
    load::count(me, ticks(up), ran_together());
    up
}
#[inline(always)]
fn say_load(text: Text, average: &Word<u32>) {
    say_hundredths(text, load::hundredths(average));
    say!(text, " ");
}
/// Hundredths, with a point in front of the last two digits.
#[inline(never)]
fn say_hundredths(text: Text, value: u64) {
    const TEN: u64 = 10;
    const HUNDRED: u64 = TEN * TEN;
    text.number(value / HUNDRED);
    let rest = value % HUNDRED;
    say!(text, ".");
    text.byte(b'0' + (rest / TEN) as u8);
    text.byte(b'0' + (rest % TEN) as u8);
}
/// Milliseconds for which programs ran in the Workers from `first` on, each so many after the one before.
#[inline(never)]
fn ran_in(first: u32, apart: u32) -> u64 {
    let mut worker = first;
    let mut ran = 0;
    while worker < WorkerId::MOST {
        ran += WorkerId::at(worker).row().ran().get() as u64;
        worker += apart;
    }
    ran
}
#[inline(always)]
fn ran_together() -> u64 {
    ran_in(0, 1)
}
/// How long all processors together had nothing to do, in ticks. Programs run by the clock on the wall, so with more Workers than
/// processors they can use more time than there was. Linux's idle time never goes back, and so this one stands still then.
#[inline(never)]
fn idle(me: Locked, up: f64, ran: u64) -> u64 {
    let told = global::idle();
    let ticks = ticks(up * global::processors() as f64 - ran as f64) as u32;
    if ticks > told.get() {
        me.set(told, ticks);
    }
    told.get() as u64
}
#[inline(always)]
fn say_machine_stat(me: Locked, text: Text, up: f64) {
    let together = ran_together();
    say!(text, "cpu  ");
    say_processor(text, ticks(together as f64), idle(me, up, together));
    // Every Worker is a processor, and when there are more of them, some share one.
    let processors = global::processors();
    for processor in 0..processors {
        say!(text, "cpu");
        text.number(processor as u64);
        say!(text, " ");
        let ran = ticks(ran_in(processor, processors) as f64);
        say_processor(text, ran, ticks(up).saturating_sub(ran));
    }
    say!(text, "intr 0\nctxt 0\nbtime ");
    text.number((booted() / MS_PER_SECOND) as u64);
    say!(text, "\nprocesses ");
    text.number(last_pid());
    say!(text, "\nprocs_running 1\nprocs_blocked 0\n");
    say!(text, "softirq 0 0 0 0 0 0 0 0 0 0 0\n");
}
/// User, nice, system and idle, and six more that mean nothing here.
#[inline(never)]
fn say_processor(text: Text, ran: u64, idle: u64) {
    text.number(ran);
    say!(text, " 0 0 ");
    text.number(idle);
    say!(text, " 0 0 0 0 0 0\n");
}
/// Nothing is ever taken from what programs could have.
#[inline(always)]
fn say_memory(text: Text) {
    let all = global::memory_bytes();
    say!(text, "MemTotal:       ");
    say_kilobytes(text, all);
    say!(text, "MemFree:        ");
    say_kilobytes(text, all);
    say!(text, "MemAvailable:   ");
    say_kilobytes(text, all);
    say!(text, "Buffers:        ");
    say_kilobytes(text, 0);
    say!(text, "Cached:         ");
    say_kilobytes(text, 0);
    say!(text, "SwapCached:     ");
    say_kilobytes(text, 0);
    say!(text, "SwapTotal:      ");
    say_kilobytes(text, 0);
    say!(text, "SwapFree:       ");
    say_kilobytes(text, 0);
}
#[inline(never)]
fn say_kilobytes(text: Text, bytes: u64) {
    const COLUMNS: u32 = 8;
    const BYTES: u64 = 1024;
    text.number_in(COLUMNS, bytes / BYTES);
    say!(text, " kB\n");
}
