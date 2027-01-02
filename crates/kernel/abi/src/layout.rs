// Made by packages/waffle/tooling/kernel-tables.ts. Do not edit.
/// Of all that the page, its Workers and the core have to agree about. Each of them has to say the same one.
pub const VERSION: i32 = 1081746734;
pub mod global {
    pub const NEXT_PID: u32 = 64;
    pub const USES: u32 = 68;
    pub const FILE_HINT: u32 = 72;
    pub const BEGAN: u32 = 80;
    pub const MEMORY_LIMIT: u32 = 88;
    pub const BROKEN: u32 = 92;
    pub const LEAVING: u32 = 96;
    pub const BLOCKS: u32 = 100;
    pub const PIPE_HINT: u32 = 104;
    pub const PART_HIGH: u32 = 108;
    pub const DEMAND: u32 = 128;
    pub const DEATHS: u32 = 192;
    pub const LOCKS_RECOVERED: u32 = 196;
    pub const UPDATES_UNDONE: u32 = 200;
    pub const WORDS_UNDONE: u32 = 204;
    pub const FIRST: u32 = 208;
    pub const OVER: u32 = 212;
    pub const OVER_STATUS: u32 = 216;
    pub const OVER_WAKE: u32 = 220;
    pub const PROCESS_LIMIT: u32 = 224;
    pub const DISK_DOING: u32 = 228;
    pub const QUEUED: u32 = 232;
    pub const ROOM: u32 = 236;
    pub const STOPPED: u32 = 240;
    pub const NOTES: u32 = 244;
    pub const SCREENS: u32 = 248;
    pub const SCREEN_WAKE: u32 = 252;
    pub const LOCKS: u32 = 256;
    pub const PIDS_AGAIN: u32 = 260;
    pub const PROC_HIGH: u32 = 264;
    pub const MARKS: u32 = 268;
    pub const STARVING: u32 = 272;
    pub const EXHAUSTED: u32 = 276;
    pub const SIGNAL_FILE_HIGH: u32 = 280;
    pub const IDLE: u32 = 284;
    pub const DISK_WAIT: u32 = 288;
    pub const LOAD_AT: u32 = 420;
    pub const LOAD_RAN: u32 = 424;
    pub const LOAD_ONE: u32 = 428;
    pub const LOAD_FIVE: u32 = 432;
    pub const LOAD_FIFTEEN: u32 = 436;
    pub const WORDS: u32 = 440;
    pub const GROUP_ROWS: u32 = 160;
    pub const GROUP_ROW_COUNT: u32 = 164;
    pub const MOST_MEMBERS: u32 = 168;
    pub const GROUP_ROW_HINT: u32 = 172;
    pub const GROUP_ROW_HIGH: u32 = 184;
    pub const MOST_MEMBER_PAGES: u32 = 188;
    pub const LOSSES: u32 = 176;
    pub const RUNNERS: u32 = 180;
}
pub mod proc {
    pub const STATE: u32 = 0;
    pub const PID: u32 = 4;
    pub const PARENT: u32 = 8;
    pub const GROUP: u32 = 12;
    pub const WORKER: u32 = 16;
    pub const STATUS: u32 = 20;
    pub const KILL: u32 = 24;
    pub const PENDING: u32 = 28;
    pub const BLOCKED: u32 = 32;
    pub const CAUGHT: u32 = 36;
    pub const IGNORED: u32 = 40;
    pub const UMASK: u32 = 44;
    pub const JOB: u32 = 48;
    pub const JOB_BLOCK: u32 = 52;
    pub const JOB_MODULE: u32 = 56;
    pub const JOB_VALUE: u32 = 60;
    pub const WAKE: u32 = 64;
    pub const JOB_BYTES: u32 = 68;
    pub const JOB_ARENA: u32 = 72;
    pub const JOB_FROM: u32 = 76;
    pub const SAVED_MASK: u32 = 80;
    pub const SUSPENDED: u32 = 84;
    pub const CRITICAL: u32 = 88;
    pub const CHILD_PID: u32 = 92;
    pub const CHILD_STATUS: u32 = 96;
    pub const NO_CHILD_WAIT: u32 = 100;
    pub const CWD: u32 = 104;
    pub const TERMINAL: u32 = 108;
    pub const FILE_LIMIT: u32 = 112;
    pub const FILE_LIMIT_HARD: u32 = 116;
    pub const UID: u32 = 120;
    pub const GID: u32 = 124;
    pub const HOME: u32 = 128;
    pub const THREAD: u32 = 132;
    pub const NEXT_THREAD: u32 = 136;
    pub const THREADS: u32 = 140;
    pub const LAST_THREAD: u32 = 144;
    pub const SHARED: u32 = 148;
    pub const EXIT: u32 = 152;
    pub const FIRST_LEFT: u32 = 156;
    pub const AFTER: u32 = 160;
    pub const MEMORY: u32 = 164;
    pub const FUTEX: u32 = 168;
    pub const FUTEX_AT: u32 = 172;
    pub const FUTEX_TURN: u32 = 176;
    pub const WAITERS: u32 = 180;
    pub const TURNS: u32 = 184;
    pub const STILL: u32 = 188;
    pub const ACTIVE: u32 = 192;
    pub const CPU: u32 = 196;
    pub const CPU_PAST: u32 = 200;
    pub const USES: u32 = 204;
    pub const SESSION: u32 = 208;
    pub const STOPPED: u32 = 212;
    pub const NEWS: u32 = 216;
    pub const NEWS_SIGNAL: u32 = 220;
    pub const NO_CHILD_STOP: u32 = 224;
    pub const EXECUTED: u32 = 228;
    pub const FD_HIGH: u32 = 232;
    pub const IS_PAGE: u32 = 236;
    pub const GATEWAY: u32 = 240;
    pub const AFTER_IN: u32 = 244;
    pub const USES_TOO: u32 = 248;
    pub const PROGRAM: u32 = 252;
    pub const HELD_BY: u32 = 256;
    pub const CPU_CHILDREN: u32 = 260;
    pub const PAGES: u32 = 264;
    pub const APP: u32 = 268;
    pub const AFTER_MASK: u32 = 272;
    pub const ALARM_BY: u32 = 276;
    pub const ALARM_AT: u32 = 280;
    pub const ALARM_EVERY: u32 = 288;
    pub const TTY_UNTIL: u32 = 296;
    pub const TTY_CALL: u32 = 304;
    pub const CLOSING: u32 = 308;
    pub const ASLEEP: u32 = 312;
    pub const FUTEX_IN: u32 = 316;
    pub const TAKEN: u32 = 320;
    pub const LIMITS: u32 = 324;
    pub const EXEC_CPU: u32 = 328;
    pub const LONG_TIMES: u32 = 340;
    pub const VERSION: u32 = 344;
    pub const STOPS: u32 = 356;
    pub const KEPT_MEMORY: u32 = 360;
    pub const CUTS: u32 = 364;
    pub const WAIT_LIST: u32 = 368;
    pub const IN_TURN: u32 = 372;
    pub const SOCKET_LIMIT: u32 = 376;
    pub const MEANWHILE: u32 = 380;
    pub const FDS: u32 = 384;
    pub const LIMIT_PAIRS: u32 = 4480;
    pub const WORDS: u32 = 4736;
    pub const RUNNER: u32 = 332;
    pub const LOST_AT: u32 = 336;
}
pub mod file {
    pub const KIND: u32 = 0;
    pub const REFS: u32 = 4;
    pub const FLAGS: u32 = 8;
    pub const TARGET: u32 = 12;
    pub const AUX: u32 = 16;
    pub const WATCHES: u32 = 20;
    pub const OWN: u32 = 24;
    pub const MARK: u32 = 28;
    pub const WORDS: u32 = 32;
    pub const UID: u32 = 16;
    pub const GID: u32 = 24;
}
pub mod pipe {
    pub const STATE: u32 = 0;
    pub const READERS: u32 = 4;
    pub const WRITERS: u32 = 8;
    pub const HEAD: u32 = 12;
    pub const TAIL: u32 = 16;
    pub const BLOCK: u32 = 20;
    pub const BYTES: u32 = 24;
    pub const NEED: u32 = 28;
    pub const SHOWN: u32 = 32;
    pub const SOURCE: u32 = 36;
    pub const READ_WAIT: u32 = 40;
    pub const WRITE_WAIT: u32 = 172;
    pub const ACCESSED: u32 = 304;
    pub const MODIFIED: u32 = 312;
    pub const CHANGED: u32 = 320;
    pub const MODE: u32 = 328;
    pub const WORDS: u32 = 336;
}
pub mod worker {
    pub const STATE: u32 = 0;
    pub const WAKE: u32 = 4;
    pub const USED: u32 = 8;
    pub const BIRTH: u32 = 12;
    pub const PAGES: u32 = 16;
    pub const DROPPED: u32 = 20;
    pub const MEMORIES: u32 = 24;
    pub const LOAD: u32 = 28;
    pub const DOING: u32 = 32;
    pub const ACTIVE: u32 = 36;
    pub const SPARE: u32 = 40;
    pub const WOKEN: u32 = 44;
    pub const RAN: u32 = 176;
    pub const WORDS: u32 = 180;
}
pub mod memory {
    pub const STATE: u32 = 0;
    pub const PAGES: u32 = 4;
    pub const MAXIMUM: u32 = 8;
    pub const KNOWN: u32 = 12;
    pub const LOST: u32 = 20;
    pub const SIZE: u32 = 28;
    pub const COUNTS: u32 = 32;
    pub const TURN: u32 = 36;
    pub const IN: u32 = 40;
    pub const IN_NEXT: u32 = 44;
    pub const TORN: u32 = 48;
    pub const NOTES: u32 = 52;
    pub const MAPS: u32 = 56;
    pub const WORDS: u32 = 64;
}
crate::numbered! { MemoryObjectKind
    Free = 0,
    File = 1,
    Part = 2,
}
pub mod memfd {
    pub const CLOEXEC: u32 = 1;
    pub const ALLOW_SEALING: u32 = 2;
    pub const HUGETLB: u32 = 4;
    pub const NOEXEC_SEAL: u32 = 8;
    pub const EXEC: u32 = 16;
}
pub mod memory_object {
    pub const KIND: u32 = 0;
    pub const FILE: u32 = 4;
    pub const SEALS: u32 = 8;
    pub const NAME: u32 = 12;
    pub const PARTS: u32 = 16;
    pub const WRITERS: u32 = 20;
    pub const WAITERS: u32 = 24;
    pub const TURNS: u32 = 28;
    pub const WORDS: u32 = 64;
}
pub mod memory_part {
    pub const KIND: u32 = 0;
    pub const OF_FILE: u32 = 4;
    pub const FROM: u32 = 8;
    pub const PIECES: u32 = 12;
    pub const NEXT_OF_FILE: u32 = 16;
    pub const MAPS: u32 = 20;
    pub const STATE: u32 = 24;
    pub const KNOWN: u32 = 28;
    pub const FILLED: u32 = 40;
    pub const BUSY: u32 = 44;
    pub const BRINGS: u32 = 48;
    pub const SAVED: u32 = 56;
    pub const WORDS: u32 = 64;
}
pub mod memory_map {
    pub const PART: u32 = 0;
    pub const MEMORY: u32 = 4;
    pub const ADDRESS: u32 = 8;
    pub const TWIN: u32 = 12;
    pub const NEXT_OF_PART: u32 = 16;
    pub const NEXT_OF_MEMORY: u32 = 20;
    pub const COUNT: u32 = 24;
    pub const FLAGS: u32 = 28;
    pub const SEEN: u32 = 32;
    pub const BROUGHT: u32 = 40;
    pub const WORDS: u32 = 64;
}
pub mod command {
    pub const SEQ: u32 = 0;
    pub const STARTED: u32 = 8;
    pub const NAME: u32 = 16;
    pub const PATH_BYTES: u32 = 32;
    pub const ARGUMENT_BYTES: u32 = 36;
    pub const TEXT: u32 = 40;
}
crate::numbered! { ProcEntry
    Top = 0,
    Cpuinfo = 2,
    Loadavg = 3,
    Meminfo = 4,
    MachineStat = 5,
    Uptime = 6,
    Sys = 7,
    SysKernel = 8,
    Osrelease = 9,
    PidMax = 10,
    Process = 11,
    Cmdline = 12,
    Comm = 13,
    Cwd = 14,
    Exe = 15,
    Fds = 16,
    Root = 17,
    Stat = 18,
    Statm = 19,
    Status = 20,
    Tasks = 21,
    Task = 22,
    TaskComm = 23,
    TaskStat = 24,
    TaskStatus = 25,
    Fd = 64,
    Own = 1,
}
pub mod proc_file {
    pub const ENTRIES: i32 = 2048;
}
crate::numbered! { Job
    None = 0,
    Exec = 1,
    Resume = 2,
    Thread = 3,
    ResumeWhole = 4,
    Begin = 5,
}
crate::numbered! { ProcessState
    Free = 0,
    Ready = 1,
    Running = 2,
    Zombie = 3,
}
crate::numbered! { WorkerState
    Off = 0,
    Idle = 1,
    Busy = 2,
    Dead = 3,
}
pub mod knows {
    pub const START: i32 = 0;
    pub const FORKS: i32 = 1;
    pub const ALL_FORKS: i32 = 2;
    pub const KINDS: i32 = 3;
}
crate::numbered! { Left
    Nobody = 0,
    FirstThread = 1,
    AllThreads = 2,
}
crate::numbered! { Futex
    None = 0,
    Waiting = 1,
    Woken = 2,
}
crate::numbered! { WaitResult
    Woken = 0,
    Changed = 1,
    Late = 2,
}
crate::numbered! { ChildNews
    None = 0,
    Stopped = 1,
    Continued = 2,
    Stopping = 3,
}
crate::numbered! { MemoryState
    None = 0,
    Free = 1,
    Used = 2,
    Kept = 3,
}
crate::numbered! { WaitFor
    Any = 0,
    Pid = 1,
    Group = 2,
}
pub mod wait_event {
    pub const ENDED: i32 = 1;
    pub const STOPPED: i32 = 2;
    pub const CONTINUED: i32 = 4;
}
pub mod child_status {
    pub const STOPPED: i32 = 127;
    pub const CONTINUED: i32 = 65535;
    pub const SENT: i32 = 65536;
}
crate::numbered! { MaskChange
    Block = 0,
    Unblock = 1,
    Set = 2,
}
crate::numbered! { Disposition
    Default = 0,
    Ignore = 1,
    Handle = 2,
}
crate::numbered! { Over
    No = 0,
    Restart = 1,
    Off = 2,
    Halt = 3,
    Init = 4,
    Stopped = 5,
}
crate::numbered! { LongTime
    Cpu = 0,
    Past = 1,
    Children = 2,
    Exec = 3,
}
pub mod long_time {
    pub const STEP: u32 = 2147483648;
    pub const MARGIN: u32 = 1073741824;
    pub const MOST_STEPS: u32 = 255;
}
pub mod reboot_command {
    pub const AUTOBOOT: u32 = 19088743;
    pub const HALT_SYSTEM: u32 = 3454992675;
    pub const POWER_OFF: u32 = 1126301404;
}
crate::numbered! { FileKind
    Free = 0,
    PipeRead = 1,
    PipeWrite = 2,
    Regular = 5,
    Directory = 6,
    Device = 7,
    Image = 8,
    Computed = 9,
    Tty = 16,
    Master = 17,
    Socket = 18,
    Event = 19,
    Timer = 20,
    Signal = 21,
    Epoll = 22,
    Fifo = 23,
    Inotify = 24,
    Process = 25,
    Folder = 26,
}
pub mod access {
    pub const READ: i32 = 1;
    pub const WRITE: i32 = 2;
}
pub mod ready {
    pub const IN: i32 = 1;
    pub const OUT: i32 = 4;
    pub const ERR: i32 = 8;
    pub const HUP: i32 = 16;
    pub const INVALID: i32 = 32;
    pub const END: i32 = 8192;
}
pub mod signal {
    pub const HUP: i32 = 1;
    pub const INT: i32 = 2;
    pub const QUIT: i32 = 3;
    pub const ILL: i32 = 4;
    pub const TRAP: i32 = 5;
    pub const BUS: i32 = 7;
    pub const FPE: i32 = 8;
    pub const KILL: i32 = 9;
    pub const SEGV: i32 = 11;
    pub const PIPE: i32 = 13;
    pub const ALRM: i32 = 14;
    pub const CHLD: i32 = 17;
    pub const CONT: i32 = 18;
    pub const STOP: i32 = 19;
    pub const TSTP: i32 = 20;
    pub const TTIN: i32 = 21;
    pub const TTOU: i32 = 22;
    pub const URG: i32 = 23;
    pub const WINCH: i32 = 28;
    pub const CANCEL: i32 = 32;
    pub const SYS: i32 = 31;
}
pub mod kept_rows {
    pub const PROCS: i32 = 8;
    pub const FILES: i32 = 32;
    pub const PIPES: i32 = 8;
    pub const BLOCKS: i32 = 8;
    pub const TERMINALS: i32 = 4;
}
pub mod kernel {
    pub const BLOCK_BASE: i32 = 121774;
    pub const BLOCK_BYTES: i32 = 65536;
    pub const COMMAND_BASE: i32 = 136240;
    pub const COMMAND_WORDS: i32 = 64;
    pub const DISK_OWNER: i32 = 65;
    pub const FD_CLOEXEC: i32 = 65536;
    pub const FD_FILE: i32 = 65535;
    pub const FD_PREOPEN: i32 = 131072;
    pub const FILE_ACCESS: i32 = 8;
    pub const FILE_BASE: i32 = 110;
    pub const FILE_FLAGS: i32 = 255;
    pub const FILE_PATH_ONLY: i32 = 4096;
    pub const FIRST_ADDED_KIND: i32 = 16;
    pub const FIRST_PID: i32 = 2;
    pub const FIRST_UMASK: i32 = 18;
    pub const HOME: i32 = 0;
    pub const KEPT_BLOCKS: i32 = 24;
    pub const KNOWN_BASE: i32 = 130094;
    pub const KNOWN_WORDS: i32 = 96;
    pub const LANES: i32 = 63;
    pub const LAST_PID: i32 = 524287;
    pub const LEAVING: i32 = 256;
    pub const LIMITS: i32 = 16;
    pub const LIMIT_IS_SET: i32 = 65536;
    pub const LIST_WORDS: i32 = 33;
    pub const MAIN_THREAD: i32 = 1;
    pub const MASK_WORDS: i32 = 32;
    pub const MAX_FDS: i32 = 1024;
    pub const MAX_FILES: i32 = 4096;
    pub const MAX_MEMORIES: i32 = 32;
    pub const MAX_PROGRAMS: i32 = 1024;
    pub const MAX_SIGNAL: i32 = 31;
    pub const MAX_TERMINALS: i32 = 32;
    pub const MAX_THREADS: i32 = 128;
    pub const MAX_WORKERS: i32 = 64;
    pub const MEMORY_BASE: i32 = 128558;
    pub const MODULE_BASE: i32 = 201776;
    pub const MODULE_WORDS: i32 = 237568;
    pub const MOST_BLOCKS: i32 = 1024;
    pub const MOST_PIPES: i32 = 1024;
    pub const MOST_PROCS: i32 = 1024;
    pub const NONE: i32 = -1;
    pub const NO_BIRTH: i32 = 0;
    pub const PAGE_OWNER: i32 = 64;
    pub const PIPE_BASE: i32 = 32878;
    pub const PIPE_BUF: i32 = 4096;
    pub const PIPE_BYTES: i32 = 65536;
    pub const PROC_BASE: i32 = 439344;
    pub const PROGRAM_WORDS: i32 = 32;
    pub const QUEUE_BASE: i32 = 129070;
    pub const ROOT_UID: i32 = 0;
    pub const SMALL_PIPE_BYTES: i32 = 4096;
    pub const TERMINAL_BASE: i32 = 122798;
    pub const TEXT_OVER: i32 = -1;
    pub const TEXT_TAG: i32 = 65536;
    pub const THREAD_OVER: i32 = -1;
    pub const USER: i32 = 1000;
    pub const WORD_BYTES: i32 = 4;
    pub const WORKER_BASE: i32 = 118894;
    pub const WOULD_BLOCK: i32 = -65536;
    pub const EVERYBODY: i32 = -1;
    pub const INIT_PID: i32 = 1;
    pub const MODULE_TAG: i32 = 2113;
}
crate::numbered! { GroupRowKind
    Free = 0,
    Memory = 1,
    Pages = 2,
    Area = 3,
    Kept = 4,
    Hold = 5,
    Publication = 6,
    Retired = 7,
}
pub mod group_row {
    pub const USED_FOR: u32 = 0;
    pub const TIMES: u32 = 4;
    pub const NEXT: u32 = 8;
    pub const PLACE: u32 = 12;
    pub const LENGTH: u32 = 16;
    pub const MADE: u32 = 20;
    pub const OWNER: u32 = 24;
    pub const PINS: u32 = 28;
    pub const MEMBERS: u32 = 24;
    pub const ROWS: u32 = 28;
    pub const WAITERS: u32 = 4;
    pub const TURNS: u32 = 20;
    pub const USES: u32 = 24;
    pub const AREA: u32 = 8;
    pub const HELD: u32 = 28;
    pub const TOPIC: u32 = 12;
    pub const META: u32 = 16;
    pub const WORDS: u32 = 32;
}
crate::numbered! { Pinned
    Never = 0,
    Before = 1,
    Now = 2,
}
pub mod group {
    pub const GROUP_KIND_BITS: i32 = 8;
    pub const GROUP_ROW_BITS: i32 = 14;
    pub const MOST_GROUP_ROWS: i32 = 16384;
    pub const MOST_LOSSES: i32 = 2147483647;
    pub const MOST_TIMES: i32 = 262143;
    pub const PAGE_BYTES: i32 = 65536;
    pub const STRIDE_BYTES: i32 = 4194304;
    pub const UNIT_BYTES: i32 = 64;
}
pub mod head {
    pub const LOCK: u32 = 4;
    pub const AT_WORK: u32 = 8;
    pub const NAMES: u32 = 12;
    pub const UNDO: u32 = 16;
    pub const INODE_FREE: u32 = 20;
    pub const INODE_HIGH: u32 = 24;
    pub const DENTRY_FREE: u32 = 28;
    pub const DENTRY_HIGH: u32 = 32;
    pub const PAGE_FREE: u32 = 36;
    pub const PAGE_HIGH: u32 = 40;
    pub const PAGES_LEFT: u32 = 44;
    pub const HANDLE_FREE: u32 = 48;
    pub const HANDLE_HIGH: u32 = 52;
    pub const DIRTY_INODES: u32 = 56;
    pub const DIRTY_DENTRIES: u32 = 60;
    pub const DIRTY_PAGES: u32 = 64;
    pub const DIRTY_PAGE_COUNT: u32 = 68;
    pub const DYING: u32 = 72;
    pub const DURABLE: u32 = 76;
    pub const DISK_IDLE: u32 = 80;
    pub const DISK_WAKE: u32 = 84;
    pub const SYNC_WANT: u32 = 88;
    pub const SYNC_DONE: u32 = 92;
    pub const SYNC_ERRNO: u32 = 96;
    pub const COMMITTING: u32 = 112;
    pub const COMMITS: u32 = 116;
    pub const CHANGES: u32 = 120;
    pub const WRITE_US: u32 = 128;
    pub const FLUSH_US: u32 = 132;
    pub const LOG_BYTES: u32 = 136;
    pub const PAGES_OUT: u32 = 140;
    pub const PAGES_IN: u32 = 144;
    pub const CHECKPOINTS: u32 = 148;
    pub const CHECKPOINT_US: u32 = 152;
    pub const CHECKPOINT_BYTES: u32 = 156;
    pub const FULL: u32 = 160;
    pub const FULL_AT: u32 = 164;
    pub const DISK_GONE: u32 = 168;
    pub const FAILED: u32 = 176;
    pub const FLUSH_MAX_US: u32 = 180;
    pub const PAGE_AGAIN: u32 = 184;
    pub const PAGE_AT: u32 = 188;
    pub const PAGES: u32 = 100;
    pub const NEXT_FILE: u32 = 104;
    pub const AWAY_FIRST: u32 = 108;
    pub const ANSWERS_FIRST: u32 = 124;
    pub const ANSWERS_KEPT: u32 = 172;
    pub const MOVED: u32 = 192;
    pub const LATEST_SAVED: u32 = 240;
    pub const WATCHED: u32 = 248;
    pub const RETIRED: u32 = 256;
    pub const DISK_HOLD: u32 = 1280;
    pub const FILE_STATE: u32 = 1284;
    pub const FILE_DOUBTS: u32 = 1288;
    pub const NAMES_IN: u32 = 1292;
    pub const NAMES_OUT: u32 = 1296;
    pub const PAGE_STOPPED: u32 = 1300;
    pub const LATEST: u32 = 1304;
    pub const QUESTIONS: u32 = 1312;
    pub const NEXT_MEMORY_FILE: u32 = 1316;
    pub const PLACES_LOST: u32 = 1320;
    pub const LOSS: u32 = 1324;
    pub const LOSS_SINCE: u32 = 1328;
    pub const MARKED: u32 = 1336;
    pub const ROOM_AWAITED: u32 = 1340;
    pub const DISK_BLOCKS: u32 = 1344;
    pub const DISK_FREE: u32 = 1348;
    pub const DISK_AVAILABLE: u32 = 1352;
    pub const DOUBTS_SETTLED: u32 = 1356;
    pub const MEMORY_INODES: u32 = 1364;
    pub const MEMORY_SLOTS: u32 = 1368;
    pub const WORK_AT: u32 = 1372;
    pub const STOP_AT: u32 = 1376;
    pub const LOST_BY: u32 = 1380;
    pub const LOST_TO: u32 = 1384;
    pub const LOST_AT: u32 = 1388;
    pub const PAGE_HIDDEN: u32 = 1392;
    pub const SEEN: u32 = 1396;
    pub const COMING_FIRST: u32 = 1400;
    pub const COMING_LAST: u32 = 1404;
    pub const COMING_IN: u32 = 1360;
    pub const MOUNTS: u32 = 1408;
    pub const HELD: u32 = 1920;
    pub const LOADS: u32 = 2432;
}
pub mod inode {
    pub const MODE: u32 = 0;
    pub const UID: u32 = 4;
    pub const GID: u32 = 8;
    pub const NLINK: u32 = 12;
    pub const SIZE: u32 = 16;
    pub const ATIME: u32 = 24;
    pub const MTIME: u32 = 32;
    pub const CTIME: u32 = 40;
    pub const SEQ: u32 = 48;
    pub const OPENS: u32 = 52;
    pub const FIRST: u32 = 56;
    pub const LAST: u32 = 60;
    pub const PARENT: u32 = 68;
    pub const COUNT: u32 = 72;
    pub const CONTENTS: u32 = 56;
    pub const VOLUME: u32 = 64;
    pub const AUX: u32 = 68;
    pub const NAMED: u32 = 72;
    pub const DIRTY: u32 = 76;
    pub const FLOCK: u32 = 80;
    pub const NEXT_DYING: u32 = 80;
    pub const FILE: u32 = 84;
    pub const DIRECT: u32 = 88;
    pub const INDIRECT: u32 = 116;
    pub const DOUBLE: u32 = 120;
    pub const ABSENT: u32 = 88;
    pub const ABOVE: u32 = 92;
    pub const COOKIE: u32 = 96;
    pub const AWAY: u32 = 100;
    pub const AWAY_COUNT: u32 = 104;
    pub const AWAY_USED: u32 = 108;
    pub const CUT: u32 = 124;
    pub const WORDS: u32 = 128;
}
pub mod dentry {
    pub const PARENT: u32 = 0;
    pub const CHILD: u32 = 4;
    pub const HASH: u32 = 8;
    pub const LENGTH: u32 = 12;
    pub const BUCKET_NEXT: u32 = 16;
    pub const NEXT: u32 = 20;
    pub const PREVIOUS: u32 = 24;
    pub const COOKIE: u32 = 28;
    pub const DIRTY: u32 = 32;
    pub const NAME: u32 = 36;
    pub const WORDS: u32 = 64;
}
pub mod overflow {
    pub const NEXT: u32 = 4;
    pub const NAME: u32 = 8;
}
pub mod handle {
    pub const INODE: u32 = 0;
    pub const FLAGS: u32 = 4;
    pub const OWNER: u32 = 8;
    pub const FLOCK: u32 = 12;
    pub const DIR_AT: u32 = 16;
    pub const NEXT: u32 = 20;
    pub const POSITION: u32 = 24;
    pub const WORDS: u32 = 32;
}
pub mod page {
    pub const NEXT: u32 = 0;
    pub const STATE: u32 = 4;
    pub const INODE: u32 = 8;
    pub const INDEX: u32 = 12;
    pub const PLACE: u32 = 16;
    pub const USED: u32 = 20;
    pub const AGAIN: u32 = 24;
    pub const WORDS: u32 = 32;
}
pub mod load {
    pub const STATE: u32 = 0;
    pub const INODE: u32 = 4;
    pub const FIRST: u32 = 8;
    pub const COUNT: u32 = 12;
    pub const ERRNO: u32 = 16;
    pub const WORDS: u32 = 32;
}
pub mod ask {
    pub const STATE: u32 = 20;
    pub const WHAT: u32 = 24;
    pub const NAME: u32 = 28;
}
pub mod mount {
    pub const STATE: u32 = 0;
    pub const ROOT: u32 = 4;
    pub const COVERED: u32 = 8;
    pub const NAME: u32 = 12;
    pub const PAGES: u32 = 16;
    pub const LIMIT: u32 = 20;
    pub const MAPS: u32 = 24;
    pub const OWN_ROOM: u32 = 28;
    pub const WORDS: u32 = 32;
}
crate::numbered! { LoadState
    None = 0,
    Asked = 1,
    Done = 2,
}
crate::numbered! { MountState
    Free = 0,
    Mounted = 1,
    Ending = 2,
}
pub mod page_state {
    pub const DIRTY: i32 = 1;
    pub const FROZEN: i32 = 2;
    pub const DROPPED: i32 = 4;
    pub const HELD: i32 = 8;
}
pub mod map_page {
    pub const FIRST: i32 = -1;
    pub const MAPS: i32 = -2;
    pub const OTHERS: i32 = -3;
    pub const AWAY: i32 = -2048;
}
pub mod dentry_flag {
    pub const SAVED: i32 = 65536;
    pub const GONE: i32 = 131072;
}
crate::numbered! { DiskState
    Awake = 0,
    Idle = 1,
    Gathering = 2,
}
crate::numbered! { Durable
    No = 0,
    Disk = 1,
    Worker = 2,
}
crate::numbered! { Absent
    None = 0,
    All = 1,
    Some = 2,
}
crate::numbered! { FileType
    Unknown = 0,
    Fifo = 1,
    Char = 2,
    Dir = 3,
    File = 4,
    Socket = 6,
    Link = 7,
}
pub mod log_record {
    pub const DROP: u32 = 1;
    pub const UNENTRY: u32 = 2;
    pub const INODE: u32 = 3;
    pub const ENTRY: u32 = 4;
    pub const TEXT: u32 = 5;
    pub const PLACED: u32 = 6;
}
pub mod saved {
    pub const MODE: u32 = 0;
    pub const NLINK: u32 = 4;
    pub const SIZE: u32 = 8;
    pub const ATIME: u32 = 12;
    pub const MTIME: u32 = 20;
    pub const CTIME: u32 = 28;
    pub const UID: u32 = 36;
    pub const GID: u32 = 40;
    pub const PARENT: u32 = 44;
    pub const COOKIE: u32 = 48;
    pub const COUNT: u32 = 52;
    pub const CONTENTS: u32 = 44;
    pub const SIZE_HIGH: u32 = 52;
    pub const AUX: u32 = 56;
    pub const WORDS: u32 = 60;
}
pub mod saved_name {
    pub const CHILD: u32 = 0;
    pub const LENGTH: u32 = 4;
    pub const NAME: u32 = 8;
}
pub mod open_flag {
    pub const CREAT: i32 = 1;
    pub const DIRECTORY: i32 = 2;
    pub const EXCL: i32 = 4;
    pub const TRUNC: i32 = 8;
    pub const WRITE: i32 = 32;
    pub const PATH: i32 = 128;
    pub const APPEND: i32 = 256;
    pub const NOFOLLOW: i32 = 512;
    pub const READ: i32 = 1024;
    pub const QUIET: i32 = 2048;
}
pub mod mode_flag {
    pub const NAMES_COME: i32 = 32768;
    pub const MEMORY_OBJECT: i32 = 32768;
    pub const NAMES_COMPUTED: i32 = 16384;
    pub const RESERVED: i32 = 16384;
    pub const OF_IMAGE: i32 = 8192;
    pub const OUTSIDE: i32 = 4096;
}
pub mod may {
    pub const SEARCH: i32 = 1;
    pub const WRITE: i32 = 2;
    pub const READ: i32 = 4;
}
pub mod told {
    pub const READ: i32 = 1;
    pub const WRITTEN: i32 = 2;
    pub const ATTRIBUTES: i32 = 4;
    pub const CLOSED_WRITER: i32 = 8;
    pub const CLOSED_READER: i32 = 16;
    pub const OPENED: i32 = 32;
    pub const MOVED_FROM: i32 = 64;
    pub const MOVED_TO: i32 = 128;
    pub const CREATED: i32 = 256;
    pub const DELETED: i32 = 512;
    pub const GONE: i32 = 1024;
    pub const MOVED: i32 = 2048;
}
pub mod name_hash {
    pub const WORD: u32 = 2654435761;
    pub const BUCKET: u32 = 2246822519;
}
pub mod store {
    pub const ANSWER_BYTES: i32 = 1;
    pub const ANSWER_ENTRIES: i32 = 4;
    pub const ANSWER_LOAD: i32 = 0;
    pub const ANSWER_PAGES: i32 = 3;
    pub const ANSWER_TABLES: i32 = 2;
    pub const AWAY_COOKIE: i32 = 1;
    pub const AWAY_EMPTY: i32 = 0;
    pub const AWAY_FIRST_PAGE: i32 = 1;
    pub const AWAY_FULL: i32 = 3;
    pub const AWAY_FULL_OF: i32 = 4;
    pub const AWAY_GIVEN_UP: i32 = -1;
    pub const AWAY_HASH: i32 = 0;
    pub const AWAY_MOST_PAGES: i32 = 512;
    pub const AWAY_PAGES: i32 = 0;
    pub const AWAY_PLACES: i32 = 512;
    pub const AWAY_WORDS: i32 = 2;
    pub const BUCKET_NAMES: i32 = 64;
    pub const COLD_MAP: i32 = -1;
    pub const COMPUTED: i32 = 1073741824;
    pub const DIRECT_PAGES: i32 = 7;
    pub const END: i32 = -1;
    pub const FIRST_COOKIE: i32 = 3;
    pub const FIRST_VOLUME: i32 = 0;
    pub const HAS_SOURCE: i32 = 1;
    pub const INLINE_NAME_WORDS: i32 = 7;
    pub const INODE_LOSS_WORDS: i32 = 1;
    pub const IS_RETIRED: i32 = 1;
    pub const LAST_COOKIE: i32 = 2147483646;
    pub const LAST_FILE: i32 = 2147483646;
    pub const LOAD_HASH: i32 = -5;
    pub const LOAD_LIST: i32 = -3;
    pub const LOAD_NAMES: i32 = -1;
    pub const LOAD_ROOM: i32 = -2;
    pub const LOAD_TABLE: i32 = -4;
    pub const LOCK_NUMBER: i32 = 255;
    pub const LOCK_OWNER: i32 = 1073741823;
    pub const LOCK_WAITERS: i32 = 1073741824;
    pub const LONGEST_NAME: i32 = 255;
    pub const LONGEST_PATH: i32 = 4095;
    pub const LONG_WRITE_PAGES: i32 = 1024;
    pub const MAX_VOLUMES: i32 = 16;
    pub const MAX_WORKERS: i32 = 256;
    pub const MEMORY_PAGES: i32 = 131072;
    pub const NAME_LENGTH: i32 = 65535;
    pub const NAME_REMOVED: i32 = 1073741824;
    pub const NO_CUT: i32 = 2147483647;
    pub const ON_DISK: i32 = -2147483648;
    pub const OVERFLOW_WORDS: i32 = 14;
    pub const PAGE: i32 = 4096;
    pub const PAGE_WORDS: i32 = 1024;
    pub const PERMISSIONS: i32 = 4095;
    pub const PLACES_LOST_LEAST: i32 = 256;
    pub const ROOM_TRIES: i32 = 64;
    pub const STEP_LOOKS: i32 = 16384;
    pub const STEP_PAGES: i32 = 256;
    pub const SYSTEM_PAGES: i32 = 640;
    pub const TURN_SHIFT: i32 = 8;
    pub const UNDO_PAIRS: i32 = 16384;
    pub const WRITE_PAGES: i32 = 64;
    pub const PAGE_BYTES: i32 = 4096;
    pub const MEMORY_PARTS: i32 = 2;
    pub const ROOT_INO: i32 = 1;
    pub const SOURCE_WORDS: i32 = 8;
    pub const FIRST_PROCESS_LOAD: i32 = 128;
}
pub mod terminal {
    pub const STATE: u32 = 0;
    pub const FOREGROUND: u32 = 12;
    pub const ROWS: u32 = 16;
    pub const COLUMNS: u32 = 20;
    pub const TERMIOS: u32 = 32;
    pub const RULES: u32 = 128;
    pub const WORDS: u32 = 720;
    pub const BLOCK: u32 = 208;
    pub const SESSION: u32 = 212;
    pub const MASTER: u32 = 216;
    pub const SLAVES: u32 = 220;
    pub const HAD_SLAVE: u32 = 224;
    pub const WIDTH_PIXELS: u32 = 228;
    pub const HEIGHT_PIXELS: u32 = 232;
    pub const LOCKED: u32 = 236;
    pub const WANTED: u32 = 240;
    pub const ASKED_SIZE: u32 = 244;
    pub const ASKED_END: u32 = 248;
    pub const READ_WAIT: u32 = 252;
    pub const ROOM_WAIT: u32 = 384;
    pub const MASTER_WAIT: u32 = 516;
    pub const OWNER: u32 = 648;
    pub const WRITER: u32 = 652;
    pub const INPUT_OVER: u32 = 656;
    pub const READER: u32 = 660;
    pub const MODE: u32 = 664;
    pub const END: u32 = 668;
}
pub mod terminal_line {
    pub const RAW_TAIL: u32 = 0;
    pub const OUT_HEAD: u32 = 4;
    pub const READ_TAIL: u32 = 8;
    pub const READ_HEAD: u32 = 12;
    pub const EDIT_HEAD: u32 = 16;
    pub const LINE_TAIL: u32 = 20;
    pub const LINE_HEAD: u32 = 24;
    pub const COLUMN: u32 = 28;
    pub const ORIGIN: u32 = 32;
    pub const FLOW: u32 = 36;
    pub const STOP_AT: u32 = 40;
    pub const MARK_AT: u32 = 44;
    pub const MARK_COLUMN: u32 = 48;
    pub const MARK_ORIGIN: u32 = 52;
    pub const LITERAL: u32 = 56;
    pub const ARRIVED: u32 = 60;
    pub const STATE_WORDS: u32 = 64;
    pub const RAW_HEAD: u32 = 64;
    pub const OUT_TAIL: u32 = 68;
    pub const SHOWN: u32 = 72;
    pub const TAKEN: u32 = 76;
    pub const WORDS: u32 = 80;
}
pub mod termios {
    pub const IFLAG: u32 = 0;
    pub const OFLAG: u32 = 4;
    pub const CFLAG: u32 = 8;
    pub const LFLAG: u32 = 12;
    pub const LINE: u32 = 16;
    pub const ISPEED: u32 = 52;
    pub const OSPEED: u32 = 56;
    pub const WORDS: u32 = 60;
}
pub mod control_character {
    pub const INTR: i32 = 0;
    pub const QUIT: i32 = 1;
    pub const ERASE: i32 = 2;
    pub const KILL: i32 = 3;
    pub const EOF: i32 = 4;
    pub const TIME: i32 = 5;
    pub const MIN: i32 = 6;
    pub const START: i32 = 8;
    pub const STOP: i32 = 9;
    pub const SUSP: i32 = 10;
    pub const EOL: i32 = 11;
    pub const REPRINT: i32 = 12;
    pub const DISCARD: i32 = 13;
    pub const WERASE: i32 = 14;
    pub const LNEXT: i32 = 15;
}
pub mod input_flag {
    pub const ISTRIP: i32 = 32;
    pub const INLCR: i32 = 64;
    pub const IGNCR: i32 = 128;
    pub const ICRNL: i32 = 256;
    pub const IXON: i32 = 1024;
    pub const IXANY: i32 = 2048;
    pub const IMAXBEL: i32 = 8192;
    pub const IUTF8: i32 = 16384;
}
pub mod output_flag {
    pub const OPOST: i32 = 1;
    pub const ONLCR: i32 = 4;
    pub const OCRNL: i32 = 8;
    pub const ONOCR: i32 = 16;
    pub const ONLRET: i32 = 32;
}
pub mod local_flag {
    pub const ISIG: i32 = 1;
    pub const ICANON: i32 = 2;
    pub const ECHO: i32 = 8;
    pub const ECHOE: i32 = 16;
    pub const ECHOK: i32 = 32;
    pub const ECHONL: i32 = 64;
    pub const NOFLSH: i32 = 128;
    pub const TOSTOP: i32 = 256;
    pub const ECHOCTL: i32 = 512;
    pub const ECHOKE: i32 = 2048;
    pub const IEXTEN: i32 = 32768;
}
pub mod new_termios {
    pub const WORD_0: i32 = 24832;
    pub const WORD_1: i32 = 5;
    pub const WORD_2: i32 = 191;
    pub const WORD_3: i32 = 35387;
    pub const WORD_4: i32 = 2132542208;
    pub const WORD_5: i32 = 16778261;
    pub const WORD_6: i32 = 437457152;
    pub const WORD_7: i32 = 386863616;
    pub const WORD_8: i32 = 22;
    pub const WORD_9: i32 = 0;
    pub const WORD_10: i32 = 0;
    pub const WORD_11: i32 = 0;
    pub const WORD_12: i32 = 0;
    pub const WORD_13: i32 = 38400;
    pub const WORD_14: i32 = 38400;
}
pub mod terminal_call {
    pub const NO_CALL: u32 = 0;
    pub const WRITES: u32 = 1;
    pub const READS: u32 = 2;
    pub const KIND: u32 = 3;
    pub const LEAST_SHIFT: u32 = 2;
    pub const TENTHS_SHIFT: u32 = 10;
}
crate::numbered! { Flush
    Input = 0,
    Output = 1,
    Both = 2,
}
crate::numbered! { FlowCall
    Stop = 0,
    Start = 1,
    SendStop = 2,
    SendStart = 3,
}
crate::numbered! { Flow
    Running = 0,
    Stopped = 1,
    Muted = 2,
    Held = 3,
    HeldMuted = 4,
}
pub mod ring {
    pub const RAW: u32 = 8192;
    pub const READ: u32 = 16384;
    pub const OUT: u32 = 32768;
    pub const ECHO: u32 = 4096;
    pub const LINES: u32 = 1024;
    pub const READABLE: u32 = 12288;
    pub const LINE: u32 = 4096;
}
pub mod pty_flag {
    pub const CLOEXEC: i32 = 1;
    pub const NONBLOCK: i32 = 2;
    pub const NOCTTY: i32 = 4;
    pub const RDONLY: i32 = 8;
    pub const WRONLY: i32 = 16;
}
pub mod pty {
    pub const PTMX: i32 = 1282;
    pub const PTY_MAJOR: i32 = 34816;
    pub const CC_BYTE: i32 = 17;
    pub const DISABLED: i32 = 0;
}
pub mod ioctl {
    pub const TCGETS: u32 = 21505;
    pub const TCSETS: u32 = 21506;
    pub const TCSETSW: u32 = 21507;
    pub const TCSETSF: u32 = 21508;
    pub const TCSBRK: u32 = 21513;
    pub const TCXONC: u32 = 21514;
    pub const TCFLSH: u32 = 21515;
    pub const TIOCSCTTY: u32 = 21518;
    pub const TIOCGPGRP: u32 = 21519;
    pub const TIOCSPGRP: u32 = 21520;
    pub const TIOCGWINSZ: u32 = 21523;
    pub const TIOCSWINSZ: u32 = 21524;
    pub const FIONREAD: u32 = 21531;
    pub const TIOCNOTTY: u32 = 21538;
    pub const TIOCGSID: u32 = 21545;
    pub const TIOCGPTN: u32 = 2147767344;
    pub const TIOCSPTLCK: u32 = 1074025521;
    pub const TIOCGPTLCK: u32 = 2147767353;
    pub const TIOCGPTPEER: u32 = 21569;
}
crate::numbered! { Master
    Nobody = 0,
    Page = 1,
    Program = 2,
}
pub mod event {
    pub const STATE: u32 = 0;
    pub const LOW: u32 = 4;
    pub const HIGH: u32 = 8;
    pub const SEMAPHORE: u32 = 12;
    pub const READ_WAIT: u32 = 16;
    pub const WRITE_WAIT: u32 = 148;
    pub const WORDS: u32 = 280;
}
pub mod timer {
    pub const STATE: u32 = 0;
    pub const CLOCK: u32 = 4;
    pub const DUE: u32 = 8;
    pub const PERIOD: u32 = 16;
    pub const TICKS: u32 = 24;
    pub const WAIT: u32 = 28;
    pub const WORDS: u32 = 160;
}
pub mod signal_file {
    pub const STATE: u32 = 0;
    pub const MASK: u32 = 4;
    pub const WAIT: u32 = 8;
    pub const WORDS: u32 = 140;
}
pub mod epoll {
    pub const STATE: u32 = 0;
    pub const FIRST_READY: u32 = 4;
    pub const LAST_READY: u32 = 8;
    pub const LOOKED: u32 = 12;
    pub const COUNT: u32 = 16;
    pub const WAIT: u32 = 20;
    pub const WORDS: u32 = 152;
}
pub mod watch {
    pub const EPOLL: u32 = 0;
    pub const FILE: u32 = 4;
    pub const FD: u32 = 8;
    pub const EVENTS: u32 = 12;
    pub const DATA_LOW: u32 = 16;
    pub const DATA_HIGH: u32 = 20;
    pub const NEXT_READY: u32 = 24;
    pub const PREVIOUS_READY: u32 = 28;
    pub const IS_READY: u32 = 32;
    pub const LINKS: u32 = 36;
    pub const WORDS: u32 = 60;
}
pub mod link {
    pub const HEAD: u32 = 0;
    pub const NEXT: u32 = 4;
    pub const PREVIOUS: u32 = 8;
    pub const WORDS: u32 = 12;
}
pub mod epoll_bit {
    pub const EXCLUSIVE: i32 = 268435456;
    pub const WAKEUP: i32 = 536870912;
    pub const ONESHOT: i32 = 1073741824;
    pub const ET: i32 = -2147483648;
}
crate::numbered! { EpollControl
    Add = 1,
    Del = 2,
    Mod = 3,
}
pub mod socket {
    pub const STATE: u32 = 0;
    pub const DOMAIN: u32 = 4;
    pub const TYPE: u32 = 8;
    pub const IN: u32 = 12;
    pub const OUT: u32 = 16;
    pub const SHUT: u32 = 20;
    pub const ERROR: u32 = 24;
    pub const PORT: u32 = 28;
    pub const PEER_PORT: u32 = 32;
    pub const PEER_PID: u32 = 36;
    pub const INODE: u32 = 40;
    pub const OPTIONS: u32 = 44;
    pub const NAME_LENGTH: u32 = 48;
    pub const FIRST: u32 = 52;
    pub const LAST: u32 = 56;
    pub const NEXT: u32 = 60;
    pub const QUEUED: u32 = 64;
    pub const BACKLOG: u32 = 68;
    pub const PEER: u32 = 72;
    pub const RECEIVE_LIMIT: u32 = 76;
    pub const SEND_LIMIT: u32 = 80;
    pub const PEER_IMAGE: u32 = 84;
    pub const LINGER: u32 = 88;
    pub const WAIT: u32 = 92;
    pub const NAME: u32 = 224;
    pub const PENDING_FIRST: u32 = 332;
    pub const PENDING_LAST: u32 = 336;
    pub const PENDING_ON: u32 = 340;
    pub const CONNECTORS: u32 = 344;
    pub const MODE: u32 = 348;
    pub const ACCESSED: u32 = 352;
    pub const MODIFIED: u32 = 360;
    pub const CHANGED: u32 = 368;
    pub const FIRST_PASSED: u32 = 376;
    pub const LAST_PASSED: u32 = 380;
    pub const IN_FLIGHT: u32 = 384;
    pub const PEERS: u32 = 388;
    pub const PEER_USER: u32 = 392;
    pub const PEER_GROUP: u32 = 396;
    pub const WORDS: u32 = 400;
}
pub mod network {
    pub const NUMBER: u32 = 0;
    pub const LISTENERS: u32 = 4;
    pub const NEXT_PORT: u32 = 8;
    pub const FIRST_DROPPED: u32 = 12;
    pub const LAST_DROPPED: u32 = 16;
    pub const PASSED: u32 = 20;
    pub const SOCKETS_PASSED: u32 = 24;
    pub const SEARCH_DUE: u32 = 28;
    pub const WORDS: u32 = 32;
}
pub mod passed_file {
    pub const FILE: u32 = 0;
    pub const NEXT: u32 = 4;
    pub const FROM: u32 = 8;
    pub const UNTIL: u32 = 12;
    pub const WORDS: u32 = 16;
}
pub mod datagram {
    pub const LENGTH: u32 = 0;
    pub const DOMAIN: u32 = 4;
    pub const WORDS: u32 = 8;
}
pub mod lock {
    pub const KIND: u32 = 0;
    pub const OWNER: u32 = 4;
    pub const INODE: u32 = 8;
    pub const MODE: u32 = 12;
    pub const START: u32 = 16;
    pub const END: u32 = 24;
    pub const WORDS: u32 = 32;
}
pub mod lock_wait {
    pub const PID: u32 = 0;
    pub const BLOCKER: u32 = 4;
    pub const WORDS: u32 = 8;
}
pub mod fifo {
    pub const INODE: u32 = 0;
    pub const PIPE: u32 = 4;
    pub const READER_OPENS: u32 = 8;
    pub const WRITER_OPENS: u32 = 12;
    pub const WANT_READER: u32 = 16;
    pub const WANT_WRITER: u32 = 148;
    pub const WORDS: u32 = 280;
}
pub mod inotify {
    pub const STATE: u32 = 0;
    pub const FIRST: u32 = 4;
    pub const READ_AT: u32 = 8;
    pub const LAST: u32 = 12;
    pub const WRITE_AT: u32 = 16;
    pub const BLOCKS: u32 = 20;
    pub const NEWEST: u32 = 24;
    pub const LOST: u32 = 28;
    pub const NUMBER: u32 = 32;
    pub const WATCHES: u32 = 36;
    pub const PAGE_WAKE: u32 = 40;
    pub const WAIT: u32 = 44;
    pub const WORDS: u32 = 176;
}
pub mod file_watch {
    pub const OWNER: u32 = 0;
    pub const NUMBER: u32 = 4;
    pub const INODE: u32 = 8;
    pub const MASK: u32 = 12;
    pub const NEXT_HERE: u32 = 16;
    pub const NEXT: u32 = 20;
    pub const WORDS: u32 = 32;
}
pub mod watching {
    pub const FREE: u32 = 0;
    pub const HIGH: u32 = 4;
    pub const COUNT: u32 = 8;
    pub const NAMES: u32 = 12;
    pub const BLOCKS: u32 = 16;
    pub const WORDS: u32 = 48;
}
pub mod notice {
    pub const NUMBER: u32 = 0;
    pub const MASK: u32 = 4;
    pub const PAIR: u32 = 8;
    pub const NAME_BYTES: u32 = 12;
    pub const WORDS: u32 = 16;
}
pub mod notice_block {
    pub const NEXT: u32 = 0;
    pub const END: u32 = 4;
    pub const WORDS: u32 = 8;
}
pub mod watch_bit {
    pub const OVERFLOW: i32 = 16384;
    pub const IGNORED: i32 = 32768;
    pub const ONLYDIR: i32 = 16777216;
    pub const DONT_FOLLOW: i32 = 33554432;
    pub const EXCL_UNLINK: i32 = 67108864;
    pub const RECURSIVE: i32 = 134217728;
    pub const MASK_CREATE: i32 = 268435456;
    pub const MASK_ADD: i32 = 536870912;
    pub const ISDIR: i32 = 1073741824;
    pub const ONESHOT: i32 = -2147483648;
    pub const CHANGES: i32 = 4095;
}
pub mod notices {
    pub const NAME_UNIT: i32 = 16;
    pub const MOST_BLOCKS: i32 = 8;
    pub const LONGEST_PATH: i32 = 4096;
    pub const EVENTS_TAG: i32 = 2145;
    pub const ROWS_TAG: i32 = 2401;
}
pub mod app {
    pub const FIRST: u32 = 0;
    pub const OWNER: u32 = 4;
    pub const LEFT: u32 = 8;
    pub const BEGINS: u32 = 12;
    pub const WORDS: u32 = 64;
}
pub mod process_file {
    pub const LIFE: u32 = 0;
    pub const PID: u32 = 4;
    pub const WAIT: u32 = 8;
    pub const WORDS: u32 = 140;
}
crate::numbered! { SocketState
    Free = 0,
    New = 1,
    Listening = 2,
    Connected = 3,
    Refused = 4,
    Dead = 5,
    Connecting = 6,
    Gone = 7,
}
crate::numbered! { SocketType
    Stream = 1,
    Dgram = 2,
}
crate::numbered! { Domain
    Inet4 = 1,
    Inet6 = 2,
    Unix = 3,
}
pub mod socket_mark {
    pub const REUSEADDR: i32 = 1;
    pub const KEEPALIVE: i32 = 2;
    pub const NODELAY: i32 = 4;
    pub const V6ONLY: i32 = 8;
    pub const BROADCAST: i32 = 16;
    pub const RESET: i32 = 32;
    pub const ANY: i32 = 256;
    pub const FRESH: i32 = 512;
    pub const GATEWAY: i32 = 1024;
    pub const HEARS_IPV4: i32 = 2048;
    pub const HEARS_IPV6: i32 = 4096;
    pub const HEARS_LOCAL: i32 = 8192;
    pub const PEER_IPV4: i32 = 16384;
}
pub mod shut {
    pub const READ: i32 = 1;
    pub const WRITE: i32 = 2;
    pub const BOTH: i32 = 3;
}
crate::numbered! { LockKind
    Flock = 1,
    Process = 2,
    File = 3,
}
crate::numbered! { LockMode
    Read = 0,
    Write = 1,
    None = 2,
}
crate::numbered! { InotifyState
    Free = 0,
    Descriptor = 1,
    Page = 2,
}
crate::numbered! { Life
    None = 0,
    Runs = 1,
    Ended = 2,
    Gone = 3,
}
pub mod feature {
    pub const APP_BASE: i32 = 371280;
    pub const DATAGRAM_PID_BIT: i32 = 4;
    pub const DATAGRAM_PORT_BIT: i32 = 16;
    pub const EPOLL_BASE: i32 = 215536;
    pub const EVENT_BASE: i32 = 201776;
    pub const FIFO_BASE: i32 = 357496;
    pub const FIRST_FREE_PORT: i32 = 32768;
    pub const INOTIFY_BASE: i32 = 359736;
    pub const LAST_PORT: i32 = 65535;
    pub const LINKS: i32 = 2;
    pub const LOCK_BASE: i32 = 351088;
    pub const LOCK_LISTS: i32 = 8;
    pub const LOCK_WAIT_BASE: i32 = 355184;
    pub const LONGEST_DATAGRAM: i32 = 65507;
    pub const LONGEST_DATAGRAM6: i32 = 65527;
    pub const MAX_APPS: i32 = 256;
    pub const MAX_EPOLLS: i32 = 64;
    pub const MAX_EVENTS: i32 = 128;
    pub const MAX_FIFOS: i32 = 32;
    pub const MAX_INOTIFY: i32 = 256;
    pub const MAX_LOCKS: i32 = 512;
    pub const MAX_PROCESS_FILES: i32 = 64;
    pub const MAX_SIGNAL_FILES: i32 = 64;
    pub const MAX_SOCKETS: i32 = 1024;
    pub const MAX_TIMERS: i32 = 64;
    pub const MAX_WATCHES: i32 = 2048;
    pub const MAX_WATCH_BLOCKS: i32 = 8;
    pub const MOST_TICKS: i32 = 1073741823;
    pub const NETWORK_BASE: i32 = 371268;
    pub const PROCESS_FILES_OPEN: i32 = 377616;
    pub const PROCESS_FILE_BASE: i32 = 375376;
    pub const SIGNAL_BASE: i32 = 213296;
    pub const SOCKET_BASE: i32 = 248688;
    pub const TIMER_BASE: i32 = 210736;
    pub const WATCHING_BASE: i32 = 371000;
    pub const WATCH_BASE: i32 = 217968;
    pub const WATCH_LISTS: i32 = 256;
    pub const WATCH_LIST_BASE: i32 = 371012;
}
pub mod region {
    pub const MAX_MEMORY_MAPS: i32 = 1024;
    pub const MAX_MEMORY_OBJECTS: i32 = 1024;
    pub const MAX_PASSED_FILES: i32 = 1280;
    pub const MAX_PORTS: i32 = 256;
    pub const MAX_PROCESS_TIMERS: i32 = 128;
    pub const MAX_QUEUED_SIGNALS: i32 = 512;
    pub const MAX_SEMAPHORES: i32 = 256;
    pub const MEMFD_NAME_MAX: i32 = 249;
    pub const MEMORY_MAP_BASE: i32 = 406304;
    pub const MEMORY_MAP_WORDS: i32 = 16;
    pub const MEMORY_OBJECT_BASE: i32 = 389920;
    pub const MEMORY_OBJECT_WORDS: i32 = 16;
    pub const PASSED_FILE_BASE: i32 = 430880;
    pub const PORT_BASE: i32 = 428832;
    pub const PORT_WORDS: i32 = 8;
    pub const PROCESS_TIMER_BASE: i32 = 426784;
    pub const PROCESS_TIMER_WORDS: i32 = 16;
    pub const QUEUED_SIGNAL_BASE: i32 = 422688;
    pub const QUEUED_SIGNAL_WORDS: i32 = 8;
    pub const SEMAPHORE_BASE: i32 = 377632;
    pub const SEMAPHORE_WORDS: i32 = 48;
    pub const TOLD_BASE: i32 = 436000;
    pub const TOLD_WORDS: i32 = 16;
    pub const UNUSED_BASE: i32 = 436016;
}
crate::numbered! { Device
    Null = 259,
    Zero = 261,
    Full = 263,
    Random = 264,
    Urandom = 265,
    Tty = 1280,
}
pub mod terminal_device {
    pub const PTY_MAJOR: i32 = 34816;
    pub const CONSOLE: i32 = 1281;
}
pub mod terminal_number {
    pub const CONSOLE: u32 = 0;
}
pub mod file_system {
    pub const PIPES: i32 = 1;
    pub const TERMINALS: i32 = 2;
    pub const OTHERS: i32 = 3;
    pub const FILES: i32 = 4;
}
crate::numbered! { Errno
    E2BIG = 1,
    EACCES = 2,
    EADDRINUSE = 3,
    EADDRNOTAVAIL = 4,
    EAFNOSUPPORT = 5,
    EAGAIN = 6,
    EALREADY = 7,
    EBADF = 8,
    EBUSY = 10,
    ECANCELED = 11,
    ECHILD = 12,
    ECONNABORTED = 13,
    ECONNREFUSED = 14,
    ECONNRESET = 15,
    EDEADLK = 16,
    EDESTADDRREQ = 17,
    EDOM = 18,
    EDQUOT = 19,
    EEXIST = 20,
    EFAULT = 21,
    EFBIG = 22,
    EHOSTUNREACH = 23,
    EINPROGRESS = 26,
    EINTR = 27,
    EINVAL = 28,
    EIO = 29,
    EISCONN = 30,
    EISDIR = 31,
    ELOOP = 32,
    EMFILE = 33,
    EMLINK = 34,
    EMSGSIZE = 35,
    ENAMETOOLONG = 37,
    ENETUNREACH = 40,
    ENFILE = 41,
    ENOBUFS = 42,
    ENODEV = 43,
    ENOENT = 44,
    ENOEXEC = 45,
    ENOLCK = 46,
    ENOMEM = 48,
    ENOPROTOOPT = 50,
    ENOSPC = 51,
    ENOSYS = 52,
    ENOTCONN = 53,
    ENOTDIR = 54,
    ENOTEMPTY = 55,
    ENOTSOCK = 57,
    ENOTSUP = 58,
    ENOTTY = 59,
    ENXIO = 60,
    EOVERFLOW = 61,
    EPERM = 63,
    EPIPE = 64,
    EPROTONOSUPPORT = 66,
    EPROTOTYPE = 67,
    ERANGE = 68,
    EROFS = 69,
    ESPIPE = 70,
    ESRCH = 71,
    ESTALE = 72,
    ETIMEDOUT = 73,
    ETXTBSY = 74,
    EXDEV = 75,
    ENOTCAPABLE = 76,
}
pub mod open {
    pub const CREAT: i32 = 1;
    pub const DIRECTORY: i32 = 2;
    pub const EXCL: i32 = 4;
    pub const TRUNC: i32 = 8;
    pub const NOCTTY: i32 = 16;
    pub const WRITE_INTENT: i32 = 32;
    pub const CLOEXEC: i32 = 64;
    pub const PATH: i32 = 128;
}
pub mod fd_flag {
    pub const APPEND: i32 = 1;
    pub const DSYNC: i32 = 2;
    pub const NONBLOCK: i32 = 4;
    pub const RSYNC: i32 = 8;
    pub const SYNC: i32 = 16;
}
pub mod dup_flag {
    pub const CLOEXEC: i32 = 1;
    pub const EXACT: i32 = 2;
}
pub mod stat_has {
    pub const MODE: i32 = 1;
    pub const OWNER: i32 = 2;
    pub const BLOCKS: i32 = 4;
    pub const FIFO: i32 = 8;
    pub const RDEV: i32 = 16;
}
pub mod resource {
    pub const PROCESSES: i32 = 6;
    pub const DESCRIPTORS: i32 = 7;
}
pub mod wait_option {
    pub const NOHANG: i32 = 1;
    pub const STOPPED: i32 = 2;
    pub const EXITED: i32 = 4;
    pub const CONTINUED: i32 = 8;
    pub const NOWAIT: i32 = 16777216;
    pub const WUSAGE: i32 = 33554432;
}
crate::numbered! { WaitId
    All = 0,
    Pid = 1,
    Pgid = 2,
}
crate::numbered! { ChildCode
    Sent = 0,
    Exited = 1,
    Killed = 2,
    Stopped = 5,
    Continued = 6,
}
crate::numbered! { Whence
    Set = 0,
    Cur = 1,
    End = 2,
}
crate::numbered! { Clock
    Realtime = 0,
    Monotonic = 1,
    ProcessCpu = 2,
    ThreadCpu = 3,
}
pub mod set_time {
    pub const ATIME: i32 = 1;
    pub const ATIME_NOW: i32 = 2;
    pub const MTIME: i32 = 4;
    pub const MTIME_NOW: i32 = 8;
}
pub mod mode_bit {
    pub const SET_USER: u32 = 2048;
    pub const SET_GROUP: u32 = 1024;
    pub const STICKY: u32 = 512;
}
pub mod signal_mode {
    pub const DEFAULT: i32 = 0;
    pub const IGNORE: i32 = 1;
    pub const HANDLE: i32 = 2;
    pub const RAISE: i32 = 3;
    pub const CHECK_FATAL: i32 = 4;
    pub const QUERY: i32 = 5;
    pub const CRITICAL_ENTER: i32 = 6;
    pub const CRITICAL_EXIT: i32 = 7;
    pub const CRITICAL_EXIT_DISPATCH: i32 = 8;
    pub const ABORT: i32 = 9;
    pub const MASK: i32 = 255;
    pub const NO_CHILD_STOP: i32 = 256;
    pub const NO_CHILD_WAIT: i32 = 512;
}
crate::numbered! { Subscription
    Clock = 0,
    FdRead = 1,
    FdWrite = 2,
    FdState = 3,
    FdRdhup = 4,
}
pub mod poll {
    pub const SUBSCRIPTION_BYTES: i32 = 48;
    pub const EVENT_BYTES: i32 = 32;
    pub const REVENTS_MARK: i32 = 32768;
    pub const REVENTS_SHIFT: i32 = 8;
    pub const RDHUP_MARK: i32 = 16384;
    pub const HANGUP: i32 = 1;
}
pub mod object_flag {
    pub const CLOEXEC: i32 = 1;
    pub const NONBLOCK: i32 = 2;
    pub const SEMAPHORE: i32 = 4;
}
pub mod timer_flag {
    pub const ABSTIME: i32 = 1;
    pub const CANCEL_ON_SET: i32 = 2;
}
crate::numbered! { TimerClockName
    Boottime = 7,
    RealtimeAlarm = 8,
    BoottimeAlarm = 9,
}
pub mod signal_record {
    pub const SIGNO: u32 = 0;
    pub const CODE: u32 = 8;
    pub const PID: u32 = 12;
    pub const STATUS: u32 = 40;
    pub const BYTES: u32 = 128;
}
pub mod record {
    pub const EVENT_BYTES: u32 = 16;
    pub const TIMER_BYTES: u32 = 32;
}
pub mod socket_flag {
    pub const BASE: i32 = 255;
    pub const CLOEXEC: i32 = 8192;
    pub const NONBLOCK: i32 = 16384;
}
pub mod message {
    pub const PEEK: i32 = 1;
    pub const WAITALL: i32 = 2;
    pub const CTRUNC: i32 = 8;
    pub const TRUNC: i32 = 32;
    pub const DONTWAIT: i32 = 64;
    pub const NOSIGNAL: i32 = 16384;
    pub const CLOEXEC: i32 = 1073741824;
}
crate::numbered! { Protocol
    Any = 0,
    Tcp = 6,
    Udp = 17,
}
crate::numbered! { OptionLevel
    Socket = 1,
    Tcp = 6,
    Ipv6 = 41,
}
crate::numbered! { SocketOption
    Reuseaddr = 2,
    Type = 3,
    Error = 4,
    Broadcast = 6,
    Sndbuf = 7,
    Rcvbuf = 8,
    Keepalive = 9,
    Linger = 13,
    Peercred = 17,
    Rcvtimeo = 20,
    Sndtimeo = 21,
    Acceptconn = 30,
    Protocol = 38,
    Domain = 39,
}
pub mod socket_wire {
    pub const FILES_PER_MESSAGE: i32 = 253;
    pub const INET4_BYTES: i32 = 7;
    pub const INET6_BYTES: i32 = 23;
    pub const IPV6_V6ONLY: i32 = 26;
    pub const LINGER_BYTES: i32 = 8;
    pub const LONGEST_ADDRESS: i32 = 4097;
    pub const NO_DOMAIN: i32 = 0;
    pub const RING_BYTES: i32 = 65536;
    pub const TCP_NODELAY: i32 = 1;
    pub const TIMEVAL_BYTES: i32 = 16;
    pub const DNS_PORT: i32 = 53;
}
pub mod wire {
    pub const CHANGEABLE_FLAGS: i32 = 5;
    pub const FT_CHAR: i32 = 2;
    pub const FT_DIR: i32 = 3;
    pub const FT_FILE: i32 = 4;
    pub const FT_SOCKET: i32 = 6;
    pub const FT_SYMLINK: i32 = 7;
    pub const FT_UNKNOWN: i32 = 0;
    pub const MOST_PIECES: i32 = 1024;
    pub const PATH_MAX: i32 = 4096;
    pub const RIGHTS_OF_POSITION: i32 = 36;
    pub const RIGHTS_REST: i32 = 1073725373;
    pub const RIGHT_READ: i32 = 2;
    pub const RIGHT_READDIR: i32 = 16384;
    pub const RIGHT_WRITE: i32 = 64;
    pub const SAVING_FLAGS: i32 = 26;
    pub const SUCCESS: i32 = 0;
    pub const TIMER_ABSTIME: i32 = 1;
    pub const WANT_END: i32 = 4;
    pub const FOLLOW: i32 = 1;
    pub const STAT_BYTES: i32 = 96;
    pub const MASK_BYTES: i32 = 8;
    pub const NO_DISPATCH: i32 = 256;
    pub const LIBC_CANCEL: i32 = 34;
    pub const FROM_THREAD: i32 = -6;
}
crate::numbered! { Place
    EntryWithoutChild = 1,
    EntryWithoutParent = 2,
    InvalidOpenFileKind = 3,
    FileWithoutHandle = 4,
    HandleWithoutNode = 5,
    InodeOfWrongType = 6,
    InvalidProcSubject = 7,
    UnreadableInode = 8,
    HandleWithWrongNode = 9,
    InodeWithoutSource = 10,
    TornPath = 11,
    DirectoryWithoutParent = 12,
    DirectoryWithoutName = 13,
    MountWithoutDirectory = 14,
    SocketWithoutPipe = 15,
    EntryOutsideItsChain = 16,
    TextWithoutPiece = 17,
    FreeRowsMissing = 18,
    FreePagesMissing = 19,
    PageWithoutInode = 20,
    PageOutsideItsFile = 21,
    PageNotFrozen = 22,
    ThreadOutsideItsProcess = 23,
    WaitListOutsideTables = 24,
    WatchWithoutBlock = 25,
    HeldPagesMissing = 26,
    InodeStillInUse = 27,
    InodeNotFree = 28,
    HandleNotFree = 29,
    FreeInode = 30,
    UnfinishedInode = 31,
    QueuedRowWithoutFile = 32,
    DroppedRowWithoutFile = 33,
    TornNameTable = 34,
}
pub mod broken {
    pub const NONE: u32 = 0;
    pub const PLACE_BITS: u32 = 8;
    pub const PLACE_MASK: u32 = 255;
}
pub mod answer {
    pub const DONE: i32 = 0;
    pub const NOT_YET: i32 = -65536;
    pub const FROM_DISK: i32 = -65537;
    pub const LOOK_AT: i32 = -65538;
    pub const LIMITED: i32 = -65539;
    pub const LIMITED_ONCE: i32 = -65540;
    pub const FROM_PAGE: i32 = -65541;
    pub const OUTSIDE: i32 = -65542;
    pub const STILL_ASKED: i32 = -65543;
    pub const BUSY: i32 = -2147483647;
    pub const NEEDS: i32 = -2147483646;
    pub const NOT_HERE: i32 = -2147483648;
}
pub mod caller {
    pub const SLOT_BITS: u32 = 16;
    pub const SLOT: u32 = 65535;
}
pub mod step {
    pub const WHOLE: u32 = 1;
    pub const LATER: u32 = 2;
    pub const MORE: u32 = 4;
    pub const AGAIN: u32 = 8;
    pub const LATE: u32 = 16;
    pub const HANDLES: u32 = 32;
    pub const PEEK: u32 = 64;
    pub const ALL: u32 = 128;
    pub const SPLIT: u32 = 256;
    pub const IN_PLACE: u32 = 512;
    pub const DISK: u32 = 1024;
    pub const CLOEXEC: u32 = 2048;
    pub const REPORT_FILES: u32 = 4096;
    pub const FILES_SHIFT: u32 = 16;
}
pub mod moved {
    pub const END_MESSAGE: u32 = 536870912;
    pub const NEEDS_MORE: u32 = 1073741824;
}
pub mod open_how {
    pub const ACCESS: i32 = 3;
    pub const FOLLOW: i32 = 4;
    pub const FD_FLAGS_SHIFT: i32 = 8;
}
pub mod open_has {
    pub const HALF: u32 = 536870912;
    pub const TOO_LONG: u32 = 1073741824;
}
pub mod spawn_how {
    pub const BEGINS_SESSION: u32 = 1;
    pub const HAS_GROUP: u32 = 2;
    pub const HAS_MASK: u32 = 4;
    pub const SHARES_MEMORY: u32 = 8;
}
pub mod job_for {
    pub const ANYBODY: i32 = -1;
    pub const IDLE: i32 = -2;
}
pub mod claimed {
    pub const SIGNAL: u32 = 63;
    pub const FROM_THREAD: u32 = 64;
}
pub mod pipe_ends {
    pub const READS: u32 = 65535;
    pub const WRITES_SHIFT: u32 = 16;
}
crate::numbered! { InputDemand
    Gone = 0,
    Waiting = 1,
    Wanted = 2,
}
pub mod wait_how {
    pub const RETURNS: i32 = 1;
    pub const KEEPS: i32 = 2;
    pub const EVENTS_SHIFT: i32 = 8;
}
pub mod taken_over {
    pub const NOT_THEIRS: i32 = -2147483648;
}
pub mod shown {
    pub const TAIL: u32 = 0;
    pub const FIRST: u32 = 4;
    pub const FIRST_BYTES: u32 = 8;
    pub const REST: u32 = 12;
}
pub mod socket_facts {
    pub const NUMBER: u32 = 0;
    pub const SHUT: u32 = 4;
    pub const IS_GONE: u32 = 8;
    pub const PID: u32 = 12;
    pub const UID: u32 = 16;
    pub const GID: u32 = 20;
    pub const GATEWAY: u32 = 24;
    pub const IMAGE: u32 = 28;
    pub const PORT: u32 = 32;
    pub const HOST_BYTES: u32 = 36;
    pub const HOST: u32 = 40;
}
crate::numbered! { ActsAs
    Itself = 0,
    User = 1,
    Name = 2,
    File = 3,
    Owned = 4,
    ForUser = 5,
}
pub mod path_how {
    pub const IS_ROOTED: u32 = 1;
    pub const ONE_VOLUME: u32 = 2;
    pub const LINKS_RELATIVE: u32 = 4;
    pub const LINKS_NONE: u32 = 8;
    pub const FOLLOWED: u32 = 16;
    pub const AS_USER: u32 = 32;
    pub const KEEPS_NAME: u32 = 64;
    pub const IS_NEW: u32 = 128;
    pub const TAKES_NAME: u32 = 256;
}
pub mod folder_file {
    pub const TYPE: u32 = 15;
    pub const NUMBER_SHIFT: u32 = 4;
}
pub mod ticket {
    pub const NO_TICKET: i32 = -1;
}
pub mod goes_on {
    pub const ANEW: i32 = -131072;
    pub const FIRST_PATH: i32 = 1;
    pub const SECOND_PATH: i32 = 2;
}
crate::numbered! { Making
    Directory = 1,
    Attributes = 2,
    Device = 3,
    Link = 4,
    Later = 5,
    Text = 6,
    Mount = 7,
}
pub mod making_how {
    pub const GIVES_OWNER: u32 = 1;
    pub const GIVES_MODE: u32 = 2;
    pub const IS_NEEDED: u32 = 4;
    pub const NAMES_COME: u32 = 8;
    pub const NAMES_COMPUTED: u32 = 16;
    pub const IF_EMPTY: u32 = 32;
    pub const IS_OURS: u32 = 64;
    pub const OF_IMAGE: u32 = 128;
    pub const REPLACES: u32 = 256;
    pub const OWN_ROOM: u32 = 512;
    pub const AS_SEEN: u32 = 1024;
}
pub mod order {
    pub const KIND: u32 = 0;
    pub const HOW: u32 = 4;
    pub const MODE: u32 = 8;
    pub const PATH_LENGTH: u32 = 12;
    pub const TEXT_LENGTH: u32 = 16;
    pub const VALUE: u32 = 20;
    pub const FILE_SIZE: u32 = 24;
    pub const UID: u32 = 24;
    pub const GID: u32 = 28;
    pub const WORDS: u32 = 32;
}
pub mod area {
    pub const STAGE: u32 = 64;
    pub const STAGE_BYTES: u32 = 8192;
    pub const DISK_STAGE: u32 = 8384;
    pub const DISK_STAGE_BYTES: u32 = 81920;
    pub const WAKES: u32 = 90304;
    pub const WAKES_BESIDE: u32 = 90432;
    pub const WAKES_WATCHERS: u32 = 90436;
    pub const WAKES_END: u32 = 90468;
    pub const POSITION: u32 = 90472;
    pub const TEXT_END: u32 = 90480;
    pub const LINKED: u32 = 90484;
    pub const LINKS: u32 = 90488;
    pub const TRAIL: u32 = 90496;
    pub const TRAIL_ROOM: u32 = 64;
    pub const TRAIL_BYTES: u32 = 8;
    pub const OPENED: u32 = 91008;
    pub const OPENED_ROOM: u32 = 8;
    pub const OPENED_COUNT: u32 = 91040;
    pub const AT_END: u32 = 91044;
    pub const TAKEN: u32 = 91048;
    pub const TAKEN_SINCE: u32 = 91052;
    pub const REST: u32 = 91056;
    pub const HELD_FROM: u32 = 91060;
    pub const COPIED: u32 = 91064;
    pub const COPY_TO: u32 = 91068;
    pub const NEED_OF: u32 = 91072;
    pub const NEED_FIRST: u32 = 91076;
    pub const NEED_COUNT: u32 = 91080;
    pub const ASKED_BEFORE: u32 = 91084;
    pub const ASKED_SAVE: u32 = 91088;
    pub const ACTS_AS: u32 = 91092;
    pub const ASKED: u32 = 91096;
    pub const ASKED_BYTES: u32 = 320;
    pub const ASKED_ROOM: u32 = 2;
    pub const HAS_MADE: u32 = 91736;
    pub const FIRST_WOKEN: u32 = 91740;
    pub const LOOK_AT: u32 = 91744;
    pub const LIMIT: u32 = 91752;
    pub const EPOLLS_ASKED: u32 = 91760;
    pub const EPOLLS_WITH_NEWS: u32 = 91768;
    pub const ASKER: u32 = 91776;
    pub const WANTED: u32 = 91780;
    pub const CLOSED: u32 = 91840;
    pub const CLOSE_ERRNO: u32 = 91844;
    pub const LEFT: u32 = 91848;
    pub const LEFT_BYTES: u32 = 24;
    pub const LEFT_ROOM: u32 = 2;
    pub const OUTSIDE: u32 = 91896;
    pub const ASIDE: u32 = 91968;
    pub const NAMED: u32 = 96128;
    pub const NAMES_KEPT: u32 = 256;
    pub const SOCKET_MASK_WORDS: u32 = 32;
    pub const REACHED: u32 = 97152;
    pub const PENDING: u32 = 97280;
    pub const PATH_BYTES: u32 = 4096;
    pub const LONGEST_PATH: u32 = 4095;
    pub const PATH_ROOM: u32 = 4160;
    pub const OUT: u32 = 0;
    pub const CHILD_TIME: u32 = 16;
    pub const FENCE: u32 = 56;
    pub const MORE: u32 = 60;
    pub const PATHS: u32 = 64;
    pub const KEPT: u32 = 8384;
    pub const KEPT_BITS: u32 = 9;
    pub const KEPT_BYTES: u32 = 160;
    pub const BYTES: u32 = 97408;
}
pub mod lane {
    pub const WINDOW_BYTES: u32 = 131072;
    pub const AHEAD_BYTES: u32 = 4194304;
}
pub mod kept {
    pub const VERSION: u32 = 0;
    pub const START: u32 = 4;
    pub const LENGTH: u32 = 8;
    pub const HOLDS: u32 = 12;
    pub const INO: u32 = 16;
    pub const UID: u32 = 20;
    pub const GID: u32 = 24;
    pub const SEQ: u32 = 28;
    pub const PATH: u32 = 32;
    pub const FOUND: u32 = 96;
    pub const NAME: u32 = 152;
    pub const WORDS: u32 = 160;
}
crate::numbered! { Wants
    Name = 0,
    ToRead = 1,
    ToChange = 2,
}
pub mod wanted {
    pub const DIRECTORY: u32 = 0;
    pub const FILE: u32 = 4;
    pub const HASH: u32 = 8;
    pub const TEXT: u32 = 12;
    pub const LENGTH: u32 = 16;
    pub const WHAT: u32 = 20;
    pub const PROGRAM: u32 = 24;
    pub const SOURCE: u32 = 28;
    pub const WORDS: u32 = 60;
}
pub mod asked {
    pub const FROM: u32 = 0;
    pub const HOW: u32 = 4;
    pub const INO: u32 = 8;
    pub const VOLUME: u32 = 12;
    pub const PARENT: u32 = 16;
    pub const MOVED: u32 = 20;
    pub const LENGTH: u32 = 24;
    pub const SINCE: u32 = 32;
    pub const CHANGED: u32 = 40;
    pub const LED: u32 = 48;
    pub const NAME_BYTES: u32 = 56;
    pub const NAME: u32 = 64;
    pub const WORDS: u32 = 320;
}
pub mod left {
    pub const DIRECTORY: u32 = 0;
    pub const FROM: u32 = 4;
    pub const UNREAD: u32 = 8;
    pub const ERRNO: u32 = 12;
    pub const WANTS_NAME: u32 = 16;
    pub const PASSED: u32 = 20;
    pub const WORDS: u32 = 24;
}
pub mod outside_facts {
    pub const UID: u32 = 0;
    pub const GID: u32 = 4;
    pub const UMASK: u32 = 8;
    pub const DEVICE: u32 = 12;
    pub const FILE_FLAGS: u32 = 16;
    pub const FILE_TYPE: u32 = 20;
    pub const FILE_ROW: u32 = 24;
    pub const WORDS: u32 = 28;
}
pub mod program {
    pub const CONTENTS: u32 = 0;
    pub const LENGTH: u32 = 8;
    pub const VOLUME: u32 = 16;
    pub const INO: u32 = 20;
    pub const ROW: u32 = 24;
    pub const HANDLE: u32 = 28;
    pub const IS_ELSEWHERE: u32 = 32;
    pub const SOURCE: u32 = 40;
    pub const WORDS: u32 = 72;
}
pub mod found {
    pub const FILE: u32 = 0;
    pub const MODE: u32 = 4;
    pub const UID: u32 = 8;
    pub const GID: u32 = 12;
    pub const LINKS: u32 = 16;
    pub const DEVICE_OR_PAGES: u32 = 20;
    pub const SIZE: u32 = 24;
    pub const ACCESSED: u32 = 32;
    pub const MODIFIED: u32 = 40;
    pub const CHANGED: u32 = 48;
    pub const WORDS: u32 = 56;
}
pub mod facts {
    pub const FOUND: u32 = 0;
    pub const CONTENTS: u32 = 56;
    pub const VOLUME: u32 = 64;
    pub const ROW: u32 = 68;
    pub const HAVE: u32 = 72;
    pub const DIRECTORY: u32 = 76;
    pub const PARENT: u32 = 80;
    pub const USER: u32 = 84;
    pub const OWNER: u32 = 88;
    pub const KEPT_BY: u32 = 92;
    pub const MOVED: u32 = 96;
    pub const NAME_BYTES: u32 = 100;
    pub const NAME_AT: u32 = 104;
    pub const TEXT_BYTES: u32 = 108;
    pub const SOURCE: u32 = 112;
    pub const NAME: u32 = 144;
    pub const WORDS: u32 = 400;
}
pub mod facts_have {
    pub const OF_IMAGE: u32 = 1;
    pub const SOURCE: u32 = 2;
    pub const SLASH: u32 = 4;
    pub const OWN_NAME: u32 = 8;
    pub const SHORT: u32 = 16;
    pub const NAMES_COME: u32 = 32;
    pub const VOLUMES: u32 = 64;
}
crate::numbered! { FactsText
    Link = 0,
    Path = 1,
    Place = 2,
    Volumes = 3,
}
pub mod taken_part {
    pub const RECORDS: u32 = 0;
    pub const LISTED: u32 = 4;
    pub const FROZEN: u32 = 8;
    pub const WORDS: u32 = 16;
}
pub mod pages_gone {
    pub const HAND: u32 = 0;
    pub const GONE: u32 = 4;
    pub const ASIDE: u32 = 8;
    pub const KEPT: u32 = 12;
    pub const WORDS: u32 = 16;
}
pub mod pages_expected {
    pub const FILE_NUMBER: u32 = 0;
    pub const BLOCK: u32 = 4;
    pub const MAP: u32 = 8;
    pub const WORDS: u32 = 16;
}
pub mod free_rows {
    pub const INODES: u32 = 0;
    pub const ENTRIES: u32 = 4;
    pub const WORDS: u32 = 8;
}
pub mod given_name {
    pub const ROW: u32 = 0;
    pub const FILE: u32 = 4;
    pub const COOKIE: u32 = 8;
    pub const LENGTH: u32 = 12;
    pub const TEXT: u32 = 16;
    pub const WORDS: u32 = 20;
}
pub mod dirent {
    pub const GO_ON: u32 = 0;
    pub const FILE: u32 = 8;
    pub const NAME_BYTES: u32 = 16;
    pub const TYPE: u32 = 20;
    pub const NAME: u32 = 24;
}
pub mod listed_name {
    pub const HASH: u32 = 0;
    pub const COOKIE: u32 = 4;
    pub const FILE: u32 = 0;
    pub const TYPE: u32 = 4;
    pub const WORDS: u32 = 8;
}
pub mod listed_as {
    pub const LEFT_OUT: i32 = 0;
    pub const SAVED: i32 = -1;
}
pub mod names_looked {
    pub const ENTRY: u32 = 0;
    pub const COOKIE: u32 = 4;
    pub const IS_OVER: u32 = 8;
    pub const WORDS: u32 = 12;
}
pub mod disk_list {
    pub const NONE: u32 = 0;
    pub const WHOLE: u32 = 1;
    pub const SHARED: u32 = 2;
    pub const LOOSE: u32 = 4;
}
crate::numbered! { Leaving
    Stays = 0,
    Gone = 1,
    NotHere = 2,
}
