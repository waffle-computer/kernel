//! Processes and threads, and the Workers that run them. Each thread has a row. That of the first is the row of its process, and
//! has what all of them share.
use super::files::Descriptor;
use crate::abi::layout::{
    ChildNews, Futex, Job, MemoryState, ProcessState, child_status, command, kernel, memory, proc,
    signal, worker,
};
use crate::abi::stored::Stored;
use crate::abi::stored_as;
use crate::at;
use crate::bytes::Bytes;
use crate::ids::{AppId, Fd, FileId, MemoryId, Slot, TerminalId, WorkerId};
use crate::rows::{piece, row, row_at};
use crate::word::{Named, OneMore, OrMinusOne, OrZero, Word};

const WORD: u32 = 4;

row! {
    /// A process, or a thread of one.
    Process at proc, proc::WORDS, aligned 16 {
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
        /// The signal that has stopped it.
        stopped: Word<OrZero<Signal>> = STOPPED;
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
        /// 0 for no limit.
        file_limit: Word<u32> = FILE_LIMIT;
        file_limit_hard: Word<u32> = FILE_LIMIT_HARD;
        job: Word<Job> = JOB;
        /// What it goes on with when all of its threads have left.
        after: Word<Job> = AFTER;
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
        first_left: Word<bool> = FIRST_LEFT;
        active: Word<bool> = ACTIVE;
        /// The wake word with which it went to sleep, see `Process::sleeps`.
        asleep: Word<i32> = ASLEEP;
        /// Somebody waits until no thread runs.
        still: Word<bool> = STILL;
        memory: Word<OrZero<MemoryId>> = MEMORY;
        pages: Word<u32> = PAGES;
        futex: Word<Futex> = FUTEX;
        waiters: Word<u32> = WAITERS;
        cpu: Word<u32> = CPU;
        cpu_past: Word<u32> = CPU_PAST;
        cpu_children: Word<u32> = CPU_CHILDREN;
        cwd: Word<OrZero<FileId>> = CWD;
        /// The open file of a call that has several steps, and a second one.
        uses: Word<OrZero<FileId>> = USES;
        uses_too: Word<OrZero<FileId>> = USES_TOO;
        /// The program that it goes on with.
        program: Word<OrZero<FileId>> = PROGRAM;
        /// The Worker that was told to stop and may still write here.
        held_by: Word<OrZero<WorkerId>> = HELD_BY;
        /// The command or app that it belongs to.
        app: Word<OrZero<AppId>> = APP;
        /// It is the page's own agent, which may take the last rows.
        is_page: Word<bool> = IS_PAGE;
        /// All descriptors from here on are free.
        fd_high: Word<u32> = FD_HIGH;
        fds: [Word<OrZero<Descriptor>>; Fd::MOST as usize] = FDS;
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
    /// Whether it waits, and nobody has woken it yet. While it waits for its turn it doesn't. TypeScript has this as `asleepAt`.
    #[inline(always)]
    pub fn sleeps(&self) -> bool {
        self.asleep().is(self.wake().get() << 1 | 1)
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
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct Uid(pub i32);
impl Uid {
    pub const ROOT: Uid = Uid(kernel::ROOT_UID);
}
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct Gid(pub i32);
impl Gid {
    pub const ROOT: Gid = Gid(kernel::ROOT_UID);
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
impl Stored for Lives {
    type Bits = i32;
    type Read = Lives;
    type Written = Lives;
    #[inline(always)]
    fn read(bits: i32) -> Lives {
        if bits == kernel::NONE {
            return Lives::Nowhere;
        }
        let number = bits as u32;
        if number < WorkerId::MOST {
            Lives::In(WorkerId::at(number))
        } else {
            Lives::Elsewhere(number)
        }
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
signals! { HUP ILL TRAP BUS FPE KILL SEGV CHLD CONT STOP TSTP TTIN TTOU URG WINCH CANCEL SYS }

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
    /// The one with the lowest number.
    #[inline(always)]
    pub fn lowest(self) -> Option<Signal> {
        if self.is_empty() {
            None
        } else {
            Signal::from_word(self.0.trailing_zeros() as i32)
        }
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
    /// The signal that ended it, if one did.
    #[inline(always)]
    pub fn signal(self) -> Option<Signal> {
        const SIGNAL: i32 = 127;
        Signal::from_word(self.0 & SIGNAL)
    }
}

// Beside the processes

row! {
    /// A Worker that runs programs.
    Worker at worker, worker::WORDS, aligned 4 {
        wake: Word<i32> = WAKE;
        /// A bit for each process of its that may go on.
        woken: [Word<u32>; kernel::MASK_WORDS as usize] = WOKEN;
        /// Milliseconds for which programs have run there, also before the last start of this number.
        ran: Word<u32> = RAN;
    }
}
impl WorkerId {
    #[inline(always)]
    pub fn row(self) -> &'static Worker {
        // SAFETY: every memory has `MAX_WORKERS` rows there, and the number of a Worker is below that.
        unsafe { row_at(kernel::WORKER_BASE as u32 * WORD, self.index()) }
    }
}
row! {
    /// The memory of a program, which others can have after it.
    Memory at memory, memory::WORDS, aligned 4 {
        state: Word<MemoryState> = STATE;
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
    const TEXT_BYTES: u32 = kernel::COMMAND_WORDS as u32 * WORD - command::TEXT;
    /// The name, the two lengths, and as much of the text as they say.
    #[inline(always)]
    pub fn used(&self) -> &Bytes {
        let text = self
            .path_bytes()
            .get()
            .wrapping_add(self.argument_bytes().get())
            .min(Command::TEXT_BYTES);
        self.named(command::TEXT - command::NAME + text.next_multiple_of(WORD))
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
}
impl Slot {
    #[inline(always)]
    pub fn command(self) -> &'static Command {
        // SAFETY: every memory has `MOST_PROCS` of these there, and the number of a slot is below that.
        unsafe { row_at(kernel::COMMAND_BASE as u32 * WORD, self.index()) }
    }
}
