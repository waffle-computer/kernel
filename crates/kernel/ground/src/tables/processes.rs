//! Processes and threads, and the Workers that run them. Each thread has a row. That of the first is the row of its process, and
//! has what all of them share.
use super::files::{Descriptor, WaitSite};
use super::memory_groups::{Loss, RunnerId};
use super::terminals::AtTerminal;
use crate::abi::Small;
use crate::abi::layout::{
    ChildNews, Futex, Job, Left, MemoryState, ProcessState, WorkerState, child_status, command,
    kernel, knows, memory, proc, signal, worker,
};
use crate::abi::mappings::InTurn;
use crate::abi::stored::Stored;
use crate::abi::stored_as;
use crate::abi::times::{Milliseconds, Moment};
use crate::at;
use crate::bytes::Bytes;
use crate::ids::{
    AppId, BlockId, Fd, FileId, InodeId, MemoryId, MemoryMapId, MemoryObjectId, Owner, ProgramId,
    Slot, TerminalId, WorkerId,
};
use crate::rows::{Field, piece, row, row_at};
use crate::word::{Named, OneMore, OrMinusOne, OrNever, OrZero, Word};

const WORD: u32 = 4;

/// A process either has a resident memory or holds copies for a future one.
/// Read the sign before decoding a table id, whose constructor masks high bits.
pub struct Resident;
impl Stored for Resident {
    type Bits = i32;
    type Read = Option<MemoryId>;
    type Written = Option<MemoryId>;
    #[inline(always)]
    fn read(bits: i32) -> Self::Read {
        MemoryId::from_word(bits.max(0))
    }
    #[inline(always)]
    fn bits(value: Self::Written) -> i32 {
        value.map_or(0, Named::word)
    }
}

pub struct PendingMaps;
impl Stored for PendingMaps {
    type Bits = i32;
    type Read = Option<MemoryMapId>;
    type Written = Option<MemoryMapId>;
    #[inline(always)]
    fn read(bits: i32) -> Self::Read {
        MemoryMapId::from_word(bits.saturating_neg().max(0))
    }
    #[inline(always)]
    fn bits(value: Self::Written) -> i32 {
        -value.map_or(0, Named::word)
    }
}

/// The one file whose length a call of the thread changes in several steps, and what owns it. Only this reads and writes the sign.
#[derive(Clone, Copy, PartialEq)]
pub enum Kept {
    Nothing,
    /// Above 0: a `truncate` by its name, from its first step to its own end. It has cut a part already, so nothing else ends that.
    ToCut(InodeId),
    /// Below 0: a resize that has charged pages behind the end. They go when it stops before its time.
    Charged(InodeId),
}
impl Stored for Kept {
    type Bits = i32;
    type Read = Kept;
    type Written = Kept;
    #[inline(always)]
    fn read(bits: i32) -> Kept {
        let Some(inode) = InodeId::from_word(bits.saturating_abs()) else {
            return Kept::Nothing;
        };
        if bits > 0 {
            Kept::ToCut(inode)
        } else {
            Kept::Charged(inode)
        }
    }
    #[inline(always)]
    fn bits(value: Kept) -> i32 {
        match value {
            Kept::Nothing => 0,
            Kept::ToCut(inode) => inode.word(),
            Kept::Charged(inode) => -inode.word(),
        }
    }
}
impl Kept {
    #[inline(always)]
    pub fn inode(self) -> Option<InodeId> {
        match self {
            Kept::Nothing => None,
            Kept::ToCut(inode) | Kept::Charged(inode) => Some(inode),
        }
    }
    #[inline(always)]
    pub fn to_cut(self) -> Option<InodeId> {
        match self {
            Kept::ToCut(inode) => Some(inode),
            Kept::Nothing | Kept::Charged(_) => None,
        }
    }
    #[inline(always)]
    pub fn charged(self) -> Option<InodeId> {
        match self {
            Kept::Charged(inode) => Some(inode),
            Kept::Nothing | Kept::ToCut(_) => None,
        }
    }
}

row! {
    /// A process, or a thread of one. It fills whole cache lines, because its neighbours belong to other Workers.
    Process at proc, proc::WORDS, aligned 64 {
        state: Word<ProcessState> = STATE;
        pid: Word<Pid> = PID;
        parent: Word<OrMinusOne<Slot>> = PARENT;
        group: Word<Pid> = GROUP;
        session: Word<Pid> = SESSION;
        terminal: Word<Controls> = TERMINAL;
        worker: Word<Lives> = WORKER;
        /// How it ended, while its parent has not asked.
        status: Word<Status> = STATUS;
        /// Why it has to go at its next check.
        kill: Word<OrZero<Reason>> = KILL;
        /// Signals that wait for this thread, and for any thread of the process.
        pending: Word<SignalSet> = PENDING;
        shared: Word<SignalSet> = SHARED;
        blocked: Word<SignalSet> = BLOCKED;
        caught: Word<SignalSet> = CAUGHT;
        ignored: Word<SignalSet> = IGNORED;
        /// It is in the middle of something that no signal may cut short.
        critical: Word<i32> = CRITICAL;
        /// Signals to its whole group that a child of this thread may get as well, see `for_child`.
        meanwhile: Word<SignalSet> = MEANWHILE;
        /// It waits in `sigsuspend`, which puts back another mask at its end.
        suspended: Word<bool> = SUSPENDED;
        saved_mask: Word<SignalSet> = SAVED_MASK;
        /// The signal that has stopped it.
        stopped: Word<OrZero<Signal>> = STOPPED;
        /// How often it was stopped. Who waits for the program outside compares that before and after a sleep.
        stops: Word<u32> = STOPS;
        /// What its parent has not been told yet.
        news: Word<ChildNews> = NEWS;
        news_signal: Word<OrZero<Signal>> = NEWS_SIGNAL;
        child_pid: Word<Pid> = CHILD_PID;
        child_status: Word<Status> = CHILD_STATUS;
        no_child_wait: Word<bool> = NO_CHILD_WAIT;
        no_child_stop: Word<bool> = NO_CHILD_STOP;
        umask: Word<u32> = UMASK;
        uid: Word<Uid> = UID;
        gid: Word<Gid> = GID;
        gateway: Word<i32> = GATEWAY;
        file_limit: Word<FileLimit> = FILE_LIMIT;
        file_limit_hard: Word<FileLimit> = FILE_LIMIT_HARD;
        /// Which of the others the process has set, a bit each.
        limits: Word<u32> = LIMITS;
        /// What a Worker has to do with it first. The words behind it say more of that.
        job: Word<Job> = JOB;
        /// Nothing when the program is in the open file `program`.
        job_program: Word<OrMinusOne<ProgramId>> = JOB_MODULE;
        /// Where its arguments or its memory are, and how many bytes.
        job_block: Word<BlockId> = JOB_BLOCK;
        job_bytes: Word<u32> = JOB_BYTES;
        /// The result of `fork`, or the argument of a thread.
        job_value: Word<i32> = JOB_VALUE;
        job_arena: Word<i32> = JOB_ARENA;
        /// Where in its memory these bytes go, or for a thread the memory.
        job_from: Word<i32> = JOB_FROM;
        /// What it goes on with when all of its threads have left.
        after: Word<Job> = AFTER;
        /// The one Worker that can start that, or nothing for any that knows the program.
        after_in: Word<OrZero<WorkerId>> = AFTER_IN;
        /// The signals that the program after it blocks.
        after_mask: Word<SignalSet> = AFTER_MASK;
        /// Moves with everything that this thread may wait for.
        wake: Word<i32> = WAKE;
        /// The row of its process.
        home: Word<Slot> = HOME;
        /// What the program calls this thread.
        thread: Word<i32> = THREAD;
        next_thread: Word<OrZero<Slot>> = NEXT_THREAD;
        /// How many there are besides the first.
        threads: Word<u32> = THREADS;
        last_thread: Word<i32> = LAST_THREAD;
        /// How the process ends once all threads have left.
        exit: Word<OneMore<Status>> = EXIT;
        /// Which threads have left. While others run, only the first can say so.
        first_left: Word<Left> = FIRST_LEFT;
        /// How many programs it has begun. A copy of its parent has 0 until it begins one.
        executed: Word<u32> = EXECUTED;
        active: Word<bool> = ACTIVE;
        /// The wake word with which it went to sleep, see `Process::sleeps`.
        asleep: Word<i32> = ASLEEP;
        /// The thread that waits until no other one runs.
        still: Word<OrZero<Slot>> = STILL;
        memory: Word<Resident> = MEMORY;
        /// While a fork moves, the negative of the detached mapping list head.
        pending_maps: Word<PendingMaps> = MEMORY;
        /// The one in which it goes on or begins its next program. That one is `Kept` until then.
        kept_memory: Word<OrZero<MemoryId>> = KEPT_MEMORY;
        pages: Word<u32> = PAGES;
        /// Whether it waits for a word of its memory, for which, and in which turn it came.
        futex: Word<Futex> = FUTEX;
        futex_at: Word<u32> = FUTEX_AT;
        futex_in: Word<OrZero<MemoryObjectId>> = FUTEX_IN;
        futex_turn: Word<u32> = FUTEX_TURN;
        /// How many threads of the process do that, and how many turns there were.
        waiters: Word<u32> = WAITERS;
        turns: Word<u32> = TURNS;
        /// How long this thread has run, the threads that are over, and the children that the process has waited for. Only
        /// `long_times.rs` reads and writes these, and `exec_cpu` and `long_times` further down.
        cpu: Word<u32> = CPU;
        cpu_past: Word<u32> = CPU_PAST;
        cpu_children: Word<u32> = CPU_CHILDREN;
        cwd: Word<OrZero<FileId>> = CWD;
        /// The open file of a call that has several steps, and a second one.
        uses: Word<OrZero<FileId>> = USES;
        uses_too: Word<OrZero<FileId>> = USES_TOO;
        /// The file of a call that changes its length in several steps. One is enough, because no signal handler runs between two of them,
        /// which could begin another cut. `kept-file.ts` fails when one does.
        cuts: Word<Kept> = CUTS;
        wait_list: Word<WaitSite> = WAIT_LIST;
        /// The first part's socket timeout, in the same units as `Socket::send_limit`. Only for later stream steps.
        socket_limit: Word<u32> = SOCKET_LIMIT;
        /// What a call of the thread at a terminal has begun, and when a `read` there gives up.
        at_terminal: Word<AtTerminal> = TTY_CALL;
        reads_until: Word<OrNever> = TTY_UNTIL;
        /// A file that no descriptor of the process has any more, and that is still to be closed.
        closing: Word<OrZero<FileId>> = CLOSING;
        taken: Word<OrZero<Signal>> = TAKEN;
        exec_cpu: Word<u32> = EXEC_CPU;
        long_times: Word<u32> = LONG_TIMES;
        /// The program that it goes on with, until that is read. One with threads keeps it, for those that start in other Workers.
        program: Word<OrZero<FileId>> = PROGRAM;
        /// For a thread that is about to start: which contents of that file its process runs.
        version: Word<i64> = VERSION;
        /// The Worker that was told to stop and may still write here.
        held_by: Word<OrZero<WorkerId>> = HELD_BY;
        /// The Worker where its program runs, when that is not the one of `worker`. It may still write into the memory.
        runner: Word<OrZero<RunnerId>> = RUNNER;
        /// Which loss of a member its own was. None while it isn't over.
        lost_at: Word<Loss> = LOST_AT;
        /// Where the thread is counted in its memory.
        in_turn: Word<InTurn> = IN_TURN;
        /// The command or app that it belongs to.
        app: Word<OrZero<AppId>> = APP;
        /// It is the page's own agent, which may take the last rows.
        is_page: Word<bool> = IS_PAGE;
        /// The thread that sees to the alarm of this process, while one is set.
        alarm_by: Word<OrZero<Slot>> = ALARM_BY;
        /// When it rings, and how long after that it rings again, or 0.
        alarm_at: Word<Moment> = ALARM_AT;
        alarm_every: Word<Milliseconds> = ALARM_EVERY;
        /// All descriptors from here on are free.
        fd_high: Word<u32> = FD_HIGH;
        fds: [Word<OrZero<Descriptor>>; Fd::MOST as usize] = FDS;
        /// They mean nothing without their bit in `limits`.
        limit_pairs: [Limit; kernel::LIMITS as usize] = LIMIT_PAIRS;
    }
}
/// How much of something a process may have. All bits are set when there is no limit.
#[repr(C)]
pub struct Limit {
    /// What holds, and how far the process may raise that.
    soft: Word<u64>,
    hard: Word<u64>,
}
// SAFETY: words, without anything between them.
unsafe impl Field for Limit {}
impl Limit {
    #[inline(always)]
    pub fn soft(&self) -> &Word<u64> {
        &self.soft
    }
    #[inline(always)]
    pub fn hard(&self) -> &Word<u64> {
        &self.hard
    }
}
/// How many descriptors a process may have. Nothing when it has not said so.
pub struct FileLimit;
impl Stored for FileLimit {
    type Bits = i32;
    type Read = Option<u32>;
    type Written = u32;
    #[inline(always)]
    fn read(bits: i32) -> Option<u32> {
        if bits == 0 {
            None
        } else {
            Some((bits & !kernel::LIMIT_IS_SET) as u32)
        }
    }
    #[inline(always)]
    fn bits(most: u32) -> i32 {
        most as i32 | kernel::LIMIT_IS_SET
    }
}
impl Slot {
    #[inline(always)]
    pub fn row(self) -> &'static Process {
        // SAFETY: `at` says that `MOST_PROCS` rows from there on are in every memory, and the number of a slot is below that. On a
        // page with fewer processes a wrong number leads into the tables behind them, which are words and bytes as well.
        unsafe { row_at(kernel::PROC_BASE as u32 * WORD, self.index()) }
    }
    /// How many rows this page uses.
    #[inline(always)]
    pub fn count() -> u32 {
        at::processes()
    }
}
impl Process {
    /// Everything between the state and the wake word, and between that and the descriptors from `fds` on: what a new process
    /// begins with as zeros.
    #[inline(always)]
    pub(crate) fn before_wake(&self) -> &Bytes {
        piece(self, WORD, proc::WAKE - WORD)
    }
    /// Whether it waits, and nobody has woken it yet. While it waits for its turn it doesn't.
    #[inline(always)]
    pub fn sleeps(&self) -> bool {
        self.asleep().is(Process::asleep_at(self.wake().get()))
    }
    /// What `asleep` says when it went to sleep at this wake word. Whoever wakes it changes that word, and then this is wrong.
    /// TypeScript has it under the same name.
    #[inline(always)]
    pub fn asleep_at(wake: i32) -> i32 {
        wake << 1 | 1
    }
    #[inline(always)]
    pub(crate) fn after_wake(&self, fds: u32) -> &Bytes {
        piece(
            self,
            proc::WAKE + WORD,
            proc::FDS + fds * WORD - proc::WAKE - WORD,
        )
    }
}

/// The number of a process, a group or a session, as programs know it.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct Pid(pub i32);
impl Small for Pid {
    #[inline(always)]
    fn small(self) -> u32 {
        self.0 as u32
    }
}
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct Uid(pub i32);
impl Uid {
    pub const ROOT: Uid = Uid(kernel::ROOT_UID);
    pub const PROGRAMS: Uid = Uid(kernel::USER);
}
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct Gid(pub i32);
impl Gid {
    pub const ROOT: Gid = Gid(kernel::ROOT_UID);
    pub const PROGRAMS: Gid = Gid(kernel::USER);
}
stored_as! {
    Pid: i32, Pid, |pid: Pid| pid.0;
    Uid: i32, Uid, |uid: Uid| uid.0;
    Gid: i32, Gid, |gid: Gid| gid.0;
}

/// The Worker where a process is.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Lives {
    Nowhere,
    In(WorkerId),
    /// With the page, or whoever else is no Worker for programs. It waits on its own wake word.
    Elsewhere(u32),
}
impl From<Owner> for Lives {
    #[inline(always)]
    fn from(owner: Owner) -> Lives {
        Lives::with(owner.index())
    }
}
impl Lives {
    /// With whoever has this number.
    #[inline(always)]
    fn with(number: u32) -> Lives {
        if number < WorkerId::MOST {
            Lives::In(WorkerId::at(number))
        } else {
            Lives::Elsewhere(number)
        }
    }
}
impl Stored for Lives {
    type Bits = i32;
    type Read = Lives;
    type Written = Lives;
    #[inline(always)]
    fn read(bits: i32) -> Lives {
        if bits == kernel::NONE {
            return Lives::Nowhere;
        }
        Lives::with(bits as u32)
    }
    #[inline(always)]
    fn bits(lives: Lives) -> i32 {
        match lives {
            Lives::Nowhere => kernel::NONE,
            Lives::In(worker) => worker.index() as i32,
            Lives::Elsewhere(number) => number as i32,
        }
    }
}

/// The terminal of a session.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Controls {
    Nothing,
    Has(TerminalId),
    /// It is gone, and this group was in its foreground. The end of the session's leader still ends that.
    Lost(Pid),
}
impl Stored for Controls {
    type Bits = i32;
    type Read = Controls;
    type Written = Controls;
    #[inline(always)]
    fn read(bits: i32) -> Controls {
        if bits < 0 {
            return Controls::Lost(Pid(bits.wrapping_neg()));
        }
        TerminalId::from_word(bits).map_or(Controls::Nothing, Controls::Has)
    }
    #[inline(always)]
    fn bits(controls: Controls) -> i32 {
        match controls {
            Controls::Nothing => 0,
            Controls::Has(terminal) => terminal.word(),
            Controls::Lost(Pid(group)) => group.wrapping_neg(),
        }
    }
}

// Signals

/// A signal by the number that programs have for it.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct Signal(core::num::NonZeroU32);
impl Named for Signal {
    #[inline(always)]
    fn from_word(word: i32) -> Option<Signal> {
        core::num::NonZeroU32::new(word as u32).map(Signal)
    }
    #[inline(always)]
    fn word(self) -> i32 {
        self.0.get() as i32
    }
}
impl Signal {
    #[inline(always)]
    pub const fn number(self) -> u32 {
        self.0.get()
    }
}
macro_rules! signals {
    ($($NAME:ident)+) => {
        impl Signal {$(
            pub const $NAME: Signal = match core::num::NonZeroU32::new(signal::$NAME as u32) {
                Some(number) => Signal(number),
                None => panic!(),
            };
        )+}
    };
}
signals! { HUP INT QUIT ILL TRAP BUS FPE KILL SEGV PIPE ALRM CHLD CONT STOP TSTP TTIN TTOU URG WINCH CANCEL SYS }

/// Some signals, each at the bit of its number. `CANCEL` is at bit 0.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct SignalSet(u32);
stored_as! { SignalSet: i32, |bits: i32| SignalSet(bits as u32), |set: SignalSet| set.0 as i32; }
impl SignalSet {
    pub const NONE: SignalSet = SignalSet(0);
    pub const ALL: SignalSet = SignalSet(u32::MAX);
    #[inline(always)]
    pub const fn from_bits(bits: u32) -> SignalSet {
        SignalSet(bits)
    }
    #[inline(always)]
    pub const fn bits(self) -> u32 {
        self.0
    }
    #[inline(always)]
    pub const fn of(signal: Signal) -> SignalSet {
        SignalSet(1u32.wrapping_shl(signal.0.get()))
    }
    pub const fn all_of(signals: &[Signal]) -> SignalSet {
        match signals {
            [] => SignalSet::NONE,
            [first, rest @ ..] => SignalSet::of(*first).and(SignalSet::all_of(rest)),
        }
    }
    /// All that are in one of the two.
    #[inline(always)]
    pub const fn and(self, other: SignalSet) -> SignalSet {
        SignalSet(self.0 | other.0)
    }
    /// Those that are in both.
    #[inline(always)]
    pub const fn within(self, other: SignalSet) -> SignalSet {
        SignalSet(self.0 & other.0)
    }
    #[inline(always)]
    pub const fn without(self, other: SignalSet) -> SignalSet {
        SignalSet(self.0 & !other.0)
    }
    #[inline(always)]
    pub const fn is_empty(self) -> bool {
        self.0 == 0
    }
    #[inline(always)]
    pub const fn has(self, signal: Signal) -> bool {
        !self.within(SignalSet::of(signal)).is_empty()
    }
    /// The one at the lowest bit.
    #[inline(always)]
    pub fn lowest(self) -> Option<Signal> {
        if self.is_empty() {
            return None;
        }
        Some(Signal::from_word(self.0.trailing_zeros() as i32).unwrap_or(Signal::CANCEL))
    }
}

/// Why a thread has to go.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    Signal(Signal),
    /// Its process ends or runs another program.
    Leaving,
}
impl Named for Reason {
    #[inline(always)]
    fn from_word(word: i32) -> Option<Reason> {
        if word == kernel::LEAVING {
            Some(Reason::Leaving)
        } else {
            Signal::from_word(word).map(Reason::Signal)
        }
    }
    #[inline(always)]
    fn word(self) -> i32 {
        match self {
            Reason::Signal(signal) => signal.word(),
            Reason::Leaving => kernel::LEAVING,
        }
    }
}

/// How a process ended or what became of it, in the number that `wait` gives.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct Status(i32);
stored_as! { Status: i32, Status, |status: Status| status.0; }
impl Status {
    /// Not a status: only a thread is over, and its process goes on.
    pub const THREAD_OVER: Status = Status(kernel::THREAD_OVER);
    pub const NONE: Status = Status(0);
    pub const CONTINUED: Status = Status(child_status::CONTINUED);
    /// Nothing became of a child: somebody has sent SIGCHLD.
    pub const SENT: Status = Status(child_status::SENT);
    #[inline(always)]
    pub const fn from_number(number: i32) -> Status {
        Status(number)
    }
    #[inline(always)]
    pub const fn number(self) -> i32 {
        self.0
    }
    /// A signal has ended it.
    #[inline(always)]
    pub fn ended_by(signal: Signal) -> Status {
        Status(signal.word())
    }
    #[inline(always)]
    pub fn stopped_by(signal: Signal) -> Status {
        Status(signal.word() << 8 | child_status::STOPPED)
    }
}

// Beside the processes

row! {
    /// A Worker that runs programs.
    Worker at worker, worker::WORDS, aligned 4 {
        state: Word<WorkerState> = STATE;
        wake: Word<i32> = WAKE;
        /// A bit for each process of its that may go on.
        woken: [Word<u32>; kernel::MASK_WORDS as usize] = WOKEN;
        /// Milliseconds for which programs have run there, also before the last start of this number.
        ran: Word<u32> = RAN;
        /// How much memory its programs have, in pages, and how much of that it has given up. The Worker counts without the lock.
        pages: Word<u32> = PAGES;
        dropped: Word<u32> = DROPPED;
        /// Which start of this number may touch the tables, or 0 for none. The page says so.
        birth: Word<i32> = BIRTH;
        /// Which of all uses of a Worker was its last one, so the page can end those that nobody has needed for long.
        used: Word<i32> = USED;
        /// What it says about itself for whoever looks for a Worker.
        memories: Word<u32> = MEMORIES;
        load: Word<u32> = LOAD;
        active: Word<u32> = ACTIVE;
        spare: Word<u32> = SPARE;
    }
}
impl WorkerId {
    #[inline(always)]
    pub fn row(self) -> &'static Worker {
        // SAFETY: every memory has `MAX_WORKERS` rows there, and the number of a Worker is below that.
        unsafe { row_at(kernel::WORKER_BASE as u32 * WORD, self.index()) }
    }
    #[inline(always)]
    pub fn knowledge(self) -> &'static Knowledge {
        // SAFETY: every memory has `MAX_WORKERS` of these there, and the number of a Worker is below that.
        unsafe { row_at(kernel::KNOWN_BASE as u32 * WORD, self.index()) }
    }
}
mod knowledge {
    use super::{kernel, knows};
    const BYTES: u32 = kernel::PROGRAM_WORDS as u32 * super::WORD;
    pub const START: u32 = knows::START as u32 * BYTES;
    pub const FORKS: u32 = knows::FORKS as u32 * BYTES;
    pub const ALL_FORKS: u32 = knows::ALL_FORKS as u32 * BYTES;
}
row! {
    /// What a Worker can do with the programs of the system image, a bit for each.
    Knowledge at knowledge, kernel::KNOWN_WORDS as u32 * WORD, aligned 4 {
        /// Start it, or a thread of it.
        start: Programs = START;
        /// Go on with a process that `fork` has made of it.
        forks: Programs = FORKS;
        /// The same, also when that needs a copy of a function that is seldom needed.
        all_forks: Programs = ALL_FORKS;
    }
}
pub type Programs = [Word<u32>; kernel::PROGRAM_WORDS as usize];
impl Slot {
    /// When its job was last given to other Workers, in milliseconds. The number goes around.
    #[inline(always)]
    pub fn sent(self) -> &'static Word<i32> {
        // SAFETY: every memory has `MOST_PROCS` of these there, and the number of a slot is below that.
        unsafe { row_at(kernel::QUEUE_BASE as u32 * WORD, self.index()) }
    }
}
row! {
    /// The memory of a program, which others can have after it.
    Memory at memory, memory::WORDS, aligned 4 {
        state: Word<MemoryState> = STATE;
        /// How much of it the program has, and how much it may have, in pages.
        pages: Word<u32> = PAGES;
        maximum: Word<u32> = MAXIMUM;
        /// The Workers that have it, a bit each.
        known: Workers = KNOWN;
        /// Workers that were told to stop and may still write into it.
        lost: Workers = LOST;
        /// How many pages the memory itself has, or 0 until a Worker has made it, and how many count for it.
        size: Word<u32> = SIZE;
        counts: Word<u32> = COUNTS;
        turn: Word<u32> = TURN;
        in_turn: Word<u32> = IN;
        in_next: Word<u32> = IN_NEXT;
        torn: Word<bool> = TORN;
        notes: Word<u32> = NOTES;
        maps: Word<OrZero<MemoryMapId>> = MAPS;
    }
}
pub type Workers = [Word<u32>; (kernel::MAX_WORKERS as u32 / u32::BITS) as usize];
impl Memory {
    /// Everything but the first word, which says whether there is one.
    #[inline(always)]
    pub(crate) fn all_but_state(&self) -> &Bytes {
        piece(self, WORD, memory::WORDS - WORD)
    }
}
impl MemoryId {
    #[inline(always)]
    pub fn row(self) -> &'static Memory {
        // SAFETY: every memory has `MAX_MEMORIES` rows there, and the number of one is below that.
        unsafe { row_at(kernel::MEMORY_BASE as u32 * WORD, self.index()) }
    }
}
row! {
    /// What `/proc` tells about a process: which file it runs, with which arguments, and since when. A thread has only a name of
    /// its own and its start.
    Command at command, kernel::COMMAND_WORDS as u32 * WORD, aligned 8 {
        /// Odd while the row changes. Readers take no lock.
        seq: Word<i32> = SEQ;
        started: Word<f64> = STARTED;
        /// 15 bytes and a zero.
        name: [Word<i64>; 2] = NAME;
        path_bytes: Word<u32> = PATH_BYTES;
        argument_bytes: Word<u32> = ARGUMENT_BYTES;
    }
}
impl Command {
    pub const NAME_BYTES: u32 = command::PATH_BYTES - command::NAME;
    /// The name and the two lengths behind it.
    pub const HEAD_BYTES: u32 = command::TEXT - command::NAME;
    /// There is so much room for the path and the arguments together.
    pub const TEXT_BYTES: u32 = kernel::COMMAND_WORDS as u32 * WORD - command::TEXT;
    /// The name, the two lengths, and as much of the text as they say.
    #[inline(always)]
    pub fn used(&self) -> &Bytes {
        let text = self
            .path_bytes()
            .get()
            .wrapping_add(self.argument_bytes().get())
            .min(Command::TEXT_BYTES);
        self.named(Command::HEAD_BYTES + text.next_multiple_of(WORD))
    }
    /// The path of the program. A length that is torn is cut.
    #[inline(always)]
    pub fn path(&self) -> &Bytes {
        let bytes = self.path_bytes().get().min(Command::TEXT_BYTES);
        piece(self, command::TEXT, bytes)
    }
    /// Its arguments, with a zero after each.
    #[inline(always)]
    pub fn arguments(&self) -> &Bytes {
        let from = self.path().len();
        let bytes = self.argument_bytes().get().min(Command::TEXT_BYTES - from);
        piece(self, command::TEXT + from, bytes)
    }
    /// So many bytes from the name on.
    #[inline(always)]
    pub fn named(&self, bytes: u32) -> &Bytes {
        piece(self, command::NAME, bytes)
    }
    /// So many bytes of the path and the arguments behind it.
    #[inline(always)]
    pub fn text(&self, bytes: u32) -> &Bytes {
        piece(self, command::TEXT, bytes)
    }
}
impl Slot {
    #[inline(always)]
    pub fn command(self) -> &'static Command {
        // SAFETY: every memory has `MOST_PROCS` of these there, and the number of a slot is below that.
        unsafe { row_at(kernel::COMMAND_BASE as u32 * WORD, self.index()) }
    }
}
