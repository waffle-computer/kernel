// Made by packages/waffle/tooling/kernel-tables.ts. Do not edit.
/// Of all numbers that the core shares with TypeScript. The module has to say the same one.
pub const VERSION: i32 = -1535579728;
pub mod global {
    pub const NEXT_PID: u32 = 64;
    pub const USES: u32 = 68;
    pub const FILE_HINT: u32 = 72;
    pub const BLOCKS: u32 = 100;
    pub const PIPE_HINT: u32 = 104;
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
    pub const IDLE: u32 = 284;
    pub const DISK_WAIT: u32 = 288;
    pub const WORDS: u32 = 420;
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
    pub const FDS: u32 = 320;
    pub const WORDS: u32 = 4416;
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
    pub const READ_WAIT: u32 = 32;
    pub const WRITE_WAIT: u32 = 164;
    pub const WORDS: u32 = 296;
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
    pub const WORDS: u32 = 32;
}
pub mod command {
    pub const SEQ: u32 = 0;
    pub const STARTED: u32 = 8;
    pub const NAME: u32 = 16;
    pub const PATH_BYTES: u32 = 32;
    pub const ARGUMENT_BYTES: u32 = 36;
    pub const TEXT: u32 = 40;
}
pub mod job {
    pub const NONE: i32 = 0;
    pub const EXEC: i32 = 1;
    pub const RESUME: i32 = 2;
    pub const THREAD: i32 = 3;
    pub const RESUME_WHOLE: i32 = 4;
}
pub mod state {
    pub const FREE: i32 = 0;
    pub const READY: i32 = 1;
    pub const RUNNING: i32 = 2;
    pub const ZOMBIE: i32 = 3;
}
pub mod worker_state {
    pub const OFF: i32 = 0;
    pub const IDLE: i32 = 1;
    pub const BUSY: i32 = 2;
    pub const DEAD: i32 = 3;
}
pub mod knows {
    pub const START: i32 = 0;
    pub const FORKS: i32 = 1;
    pub const ALL_FORKS: i32 = 2;
    pub const KINDS: i32 = 3;
}
pub mod futex {
    pub const NONE: i32 = 0;
    pub const WAITING: i32 = 1;
    pub const WOKEN: i32 = 2;
}
pub mod wait_result {
    pub const WOKEN: i32 = 0;
    pub const CHANGED: i32 = 1;
    pub const LATE: i32 = 2;
}
pub mod news {
    pub const NONE: i32 = 0;
    pub const STOPPED: i32 = 1;
    pub const CONTINUED: i32 = 2;
}
pub mod memory_state {
    pub const NONE: i32 = 0;
    pub const FREE: i32 = 1;
    pub const USED: i32 = 2;
}
pub mod wait_for {
    pub const ANY: i32 = 0;
    pub const PID: i32 = 1;
    pub const GROUP: i32 = 2;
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
pub mod mask_change {
    pub const BLOCK: i32 = 0;
    pub const UNBLOCK: i32 = 1;
    pub const SET: i32 = 2;
}
pub mod disposition {
    pub const DEFAULT: i32 = 0;
    pub const IGNORE: i32 = 1;
    pub const HANDLE: i32 = 2;
}
pub mod over {
    pub const NO: i32 = 0;
    pub const RESTART: i32 = 1;
    pub const OFF: i32 = 2;
    pub const HALT: i32 = 3;
    pub const INIT: i32 = 4;
    pub const STOPPED: i32 = 5;
}
pub mod file_kind {
    pub const FREE: i32 = 0;
    pub const PIPE_READ: i32 = 1;
    pub const PIPE_WRITE: i32 = 2;
    pub const TERMINAL: i32 = 4;
    pub const REGULAR: i32 = 5;
    pub const DIRECTORY: i32 = 6;
    pub const DEVICE: i32 = 7;
    pub const IMAGE: i32 = 8;
    pub const COMPUTED: i32 = 9;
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
pub mod kernel_errno {
    pub const ACCES: i32 = 2;
    pub const AGAIN: i32 = 6;
    pub const BADF: i32 = 8;
    pub const BUSY: i32 = 10;
    pub const CHILD: i32 = 12;
    pub const EXIST: i32 = 20;
    pub const FAULT: i32 = 21;
    pub const INTR: i32 = 27;
    pub const INVAL: i32 = 28;
    pub const IO: i32 = 29;
    pub const ISDIR: i32 = 31;
    pub const LOOP: i32 = 32;
    pub const MFILE: i32 = 33;
    pub const NFILE: i32 = 41;
    pub const NOENT: i32 = 44;
    pub const NOMEM: i32 = 48;
    pub const NOSPC: i32 = 51;
    pub const NOEXEC: i32 = 45;
    pub const NOSYS: i32 = 52;
    pub const NOTDIR: i32 = 54;
    pub const NOTTY: i32 = 59;
    pub const PERM: i32 = 63;
    pub const PIPE: i32 = 64;
    pub const ROFS: i32 = 69;
    pub const SPIPE: i32 = 70;
    pub const SRCH: i32 = 71;
}
pub mod signal {
    pub const HUP: i32 = 1;
    pub const INT: i32 = 2;
    pub const ILL: i32 = 4;
    pub const TRAP: i32 = 5;
    pub const BUS: i32 = 7;
    pub const FPE: i32 = 8;
    pub const KILL: i32 = 9;
    pub const SEGV: i32 = 11;
    pub const PIPE: i32 = 13;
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
    pub const BLOCK_BASE: i32 = 111529;
    pub const BLOCK_BYTES: i32 = 65536;
    pub const COMMAND_BASE: i32 = 125744;
    pub const COMMAND_WORDS: i32 = 64;
    pub const DISK_OWNER: i32 = 65;
    pub const FD_CLOEXEC: i32 = 65536;
    pub const FD_FILE: i32 = 65535;
    pub const FD_PREOPEN: i32 = 131072;
    pub const FILE_ACCESS: i32 = 8;
    pub const FILE_BASE: i32 = 105;
    pub const FILE_FLAGS: i32 = 255;
    pub const FILE_PATH_ONLY: i32 = 4096;
    pub const FIRST_ADDED_KIND: i32 = 16;
    pub const FIRST_PID: i32 = 2;
    pub const HOME: i32 = 0;
    pub const KEPT_BLOCKS: i32 = 24;
    pub const KNOWN_BASE: i32 = 119593;
    pub const KNOWN_WORDS: i32 = 96;
    pub const LAST_PID: i32 = 4194303;
    pub const LEAVING: i32 = 256;
    pub const LIST_WORDS: i32 = 33;
    pub const MAIN_THREAD: i32 = 1;
    pub const MASK_WORDS: i32 = 32;
    pub const MAX_FDS: i32 = 1024;
    pub const MAX_FILES: i32 = 4096;
    pub const MAX_MEMORIES: i32 = 32;
    pub const MAX_PROGRAMS: i32 = 1024;
    pub const MAX_SIGNAL: i32 = 31;
    pub const MAX_TERMINALS: i32 = 32;
    pub const MAX_THREADS: i32 = 32;
    pub const MAX_WORKERS: i32 = 64;
    pub const MEMORY_BASE: i32 = 118313;
    pub const MODULE_BASE: i32 = 191280;
    pub const MODULE_WORDS: i32 = 204800;
    pub const MOST_BLOCKS: i32 = 1024;
    pub const MOST_PIPES: i32 = 1024;
    pub const MOST_PROCS: i32 = 1024;
    pub const NONE: i32 = -1;
    pub const OWNER_WORDS: i32 = 3;
    pub const PAGE_OWNER: i32 = 64;
    pub const PIPE_BASE: i32 = 32873;
    pub const PIPE_BUF: i32 = 4096;
    pub const PIPE_BYTES: i32 = 65536;
    pub const PROC_BASE: i32 = 396080;
    pub const PROGRAM_WORDS: i32 = 32;
    pub const QUEUE_BASE: i32 = 118569;
    pub const ROOT_UID: i32 = 0;
    pub const SMALL_PIPE_BYTES: i32 = 4096;
    pub const TERMINAL_BASE: i32 = 112553;
    pub const TERMIOS_WORDS: i32 = 15;
    pub const THREAD_OVER: i32 = -1;
    pub const USER: i32 = 1000;
    pub const WANT_END: i32 = 4;
    pub const WORD_BYTES: i32 = 4;
    pub const WORKER_BASE: i32 = 108649;
    pub const WOULD_BLOCK: i32 = -65536;
    pub const INIT_PID: i32 = 1;
    pub const MODULE_TAG: i32 = 2113;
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
    pub const RECOVERIES: u32 = 108;
    pub const COMMITTING: u32 = 112;
    pub const COMMITS: u32 = 116;
    pub const CHANGES: u32 = 120;
    pub const LOCK_US: u32 = 124;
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
    pub const LOCK_MAX_US: u32 = 172;
    pub const FAILED: u32 = 176;
    pub const FLUSH_MAX_US: u32 = 180;
    pub const PAGE_AGAIN: u32 = 184;
    pub const PAGE_AT: u32 = 188;
    pub const PAGES: u32 = 100;
    pub const NEXT_FILE: u32 = 104;
    pub const MOVED: u32 = 192;
    pub const WATCHED: u32 = 248;
    pub const RETIRED: u32 = 256;
    pub const DISK_HOLD: u32 = 1280;
    pub const FILE_STATE: u32 = 1284;
    pub const FILE_DOUBTS: u32 = 1288;
    pub const NAMES_IN: u32 = 1292;
    pub const NAMES_OUT: u32 = 1296;
    pub const LATEST: u32 = 1304;
    pub const QUESTIONS: u32 = 1312;
    pub const NEXT_MEMORY_FILE: u32 = 1316;
    pub const PLACES_LOST: u32 = 1320;
    pub const LOSS: u32 = 1324;
    pub const LOSS_SINCE: u32 = 1328;
    pub const MARKED: u32 = 1336;
    pub const MOUNTS: u32 = 1344;
    pub const LOADS: u32 = 1856;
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
pub mod mount {
    pub const STATE: u32 = 0;
    pub const ROOT: u32 = 4;
    pub const COVERED: u32 = 8;
    pub const NAME: u32 = 12;
    pub const PAGES: u32 = 16;
    pub const LIMIT: u32 = 20;
    pub const MAPS: u32 = 24;
    pub const WORDS: u32 = 32;
}
pub mod load_state {
    pub const NONE: i32 = 0;
    pub const ASKED: i32 = 1;
    pub const DONE: i32 = 2;
}
pub mod mount_state {
    pub const FREE: i32 = 0;
    pub const MOUNTED: i32 = 1;
    pub const ENDING: i32 = 2;
}
pub mod page_state {
    pub const DIRTY: i32 = 1;
    pub const FROZEN: i32 = 2;
    pub const DROPPED: i32 = 4;
}
pub mod map_page {
    pub const FIRST: i32 = -1;
    pub const MAPS: i32 = -2;
    pub const OTHERS: i32 = -3;
}
pub mod dentry_flag {
    pub const SAVED: i32 = 65536;
    pub const GONE: i32 = 131072;
}
pub mod disk_state {
    pub const AWAKE: i32 = 0;
    pub const IDLE: i32 = 1;
    pub const GATHERING: i32 = 2;
}
pub mod file_type {
    pub const UNKNOWN: i32 = 0;
    pub const FIFO: i32 = 1;
    pub const CHAR: i32 = 2;
    pub const DIR: i32 = 3;
    pub const FILE: i32 = 4;
    pub const LINK: i32 = 7;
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
pub mod store_errno {
    pub const ACCES: i32 = 2;
    pub const AGAIN: i32 = 6;
    pub const BADF: i32 = 8;
    pub const BUSY: i32 = 10;
    pub const EXIST: i32 = 20;
    pub const FBIG: i32 = 22;
    pub const INVAL: i32 = 28;
    pub const IO: i32 = 29;
    pub const ISDIR: i32 = 31;
    pub const LOOP: i32 = 32;
    pub const NAMETOOLONG: i32 = 37;
    pub const NFILE: i32 = 41;
    pub const NOENT: i32 = 44;
    pub const NOMEM: i32 = 48;
    pub const NOSPC: i32 = 51;
    pub const NOSYS: i32 = 52;
    pub const NOTDIR: i32 = 54;
    pub const NOTEMPTY: i32 = 55;
    pub const NOTSUP: i32 = 58;
    pub const PERM: i32 = 63;
    pub const XDEV: i32 = 75;
}
pub mod mode_flag {
    pub const NAMES_COME: i32 = 32768;
    pub const NAMES_COMPUTED: i32 = 16384;
    pub const OF_IMAGE: i32 = 8192;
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
    pub const BUCKET_NAMES: i32 = 64;
    pub const COLD_MAP: i32 = -1;
    pub const COMPUTED: i32 = 1073741824;
    pub const DIRECT_PAGES: i32 = 7;
    pub const END: i32 = -1;
    pub const FIRST_COOKIE: i32 = 3;
    pub const FIRST_VOLUME: i32 = 0;
    pub const HAS_SOURCE: i32 = 1;
    pub const INLINE_NAME_WORDS: i32 = 7;
    pub const IS_RETIRED: i32 = 1;
    pub const LAST_COOKIE: i32 = 2147483646;
    pub const LAST_FILE: i32 = 2147483646;
    pub const LOAD_NAMES: i32 = -1;
    pub const LOAD_ROOM: i32 = -2;
    pub const LOCK_NUMBER: i32 = 255;
    pub const LOCK_OWNER: i32 = 1073741823;
    pub const LOCK_WAITERS: i32 = 1073741824;
    pub const LONGEST_NAME: i32 = 255;
    pub const LONGEST_PATH: i32 = 4095;
    pub const LONG_COPY: i32 = 65536;
    pub const MAX_VOLUMES: i32 = 16;
    pub const MAX_WORKERS: i32 = 256;
    pub const MEMORY_PLACES: i32 = 131072;
    pub const MOST_LINK_TEXT: i32 = 16384;
    pub const NAME_LENGTH: i32 = 65535;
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
    pub const UNDO_PAIRS: i32 = 8192;
    pub const WRITE_PAGES: i32 = 64;
    pub const PAGE_BYTES: i32 = 4096;
    pub const ROOT_INO: i32 = 1;
    pub const FIRST_PROCESS_LOAD: i32 = 128;
}
pub mod terminal {
    pub const STATE: u32 = 0;
    pub const INPUT: u32 = 4;
    pub const OUTPUT: u32 = 8;
    pub const FOREGROUND: u32 = 12;
    pub const ROWS: u32 = 16;
    pub const COLUMNS: u32 = 20;
    pub const TERMIOS: u32 = 32;
    pub const RULES: u32 = 128;
    pub const WORDS: u32 = 720;
    pub const BLOCK: u32 = 204;
    pub const SESSION: u32 = 208;
    pub const MASTER: u32 = 212;
    pub const SLAVES: u32 = 216;
    pub const HAD_SLAVE: u32 = 220;
    pub const WIDTH_PIXELS: u32 = 224;
    pub const HEIGHT_PIXELS: u32 = 228;
    pub const LOCKED: u32 = 232;
    pub const WANTED: u32 = 236;
    pub const ASKED_SIZE: u32 = 240;
    pub const ASKED_END: u32 = 244;
    pub const READ_WAIT: u32 = 248;
    pub const ROOM_WAIT: u32 = 380;
    pub const MASTER_WAIT: u32 = 512;
    pub const OWNER: u32 = 644;
    pub const WRITER: u32 = 648;
    pub const END: u32 = 652;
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
    pub const WORDS: u32 = 76;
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
pub mod master {
    pub const NOBODY: i32 = 0;
    pub const PAGE: i32 = 1;
    pub const PROGRAM: i32 = 2;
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
    pub const WORDS: u32 = 48;
}
pub mod signal_file {
    pub const STATE: u32 = 0;
    pub const MASK: u32 = 4;
    pub const WAIT: u32 = 8;
    pub const WORDS: u32 = 32;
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
    pub const WAIT: u32 = 84;
    pub const NAME: u32 = 216;
    pub const WORDS: u32 = 324;
}
pub mod network {
    pub const NUMBER: u32 = 0;
    pub const LISTENERS: u32 = 4;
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
    pub const BLOCKS: u32 = 12;
    pub const WORDS: u32 = 44;
}
pub mod socket_state {
    pub const FREE: i32 = 0;
    pub const NEW: i32 = 1;
    pub const LISTENING: i32 = 2;
    pub const CONNECTED: i32 = 3;
    pub const REFUSED: i32 = 4;
    pub const DEAD: i32 = 5;
    pub const CONNECTING: i32 = 6;
}
pub mod socket_type {
    pub const STREAM: i32 = 1;
    pub const DGRAM: i32 = 2;
}
pub mod shut {
    pub const READ: i32 = 1;
    pub const WRITE: i32 = 2;
    pub const BOTH: i32 = 3;
}
pub mod net_errno {
    pub const ADDRINUSE: i32 = 3;
    pub const ADDRNOTAVAIL: i32 = 4;
    pub const AFNOSUPPORT: i32 = 5;
    pub const ALREADY: i32 = 7;
    pub const CONNABORTED: i32 = 13;
    pub const CONNREFUSED: i32 = 14;
    pub const CONNRESET: i32 = 15;
    pub const DESTADDRREQ: i32 = 17;
    pub const INPROGRESS: i32 = 26;
    pub const ISCONN: i32 = 30;
    pub const MSGSIZE: i32 = 35;
    pub const NETUNREACH: i32 = 40;
    pub const NOTCONN: i32 = 53;
    pub const NOTSOCK: i32 = 57;
    pub const OPNOTSUPP: i32 = 58;
    pub const PROTONOSUPPORT: i32 = 66;
    pub const PROTOTYPE: i32 = 67;
}
pub mod lock_kind {
    pub const FLOCK: i32 = 1;
    pub const PROCESS: i32 = 2;
    pub const FILE: i32 = 3;
}
pub mod lock_mode {
    pub const READ: i32 = 0;
    pub const WRITE: i32 = 1;
    pub const NONE: i32 = 2;
}
pub mod lock_errno {
    pub const AGAIN: i32 = 6;
    pub const DEADLK: i32 = 16;
    pub const NOLCK: i32 = 46;
}
pub mod inotify_state {
    pub const FREE: i32 = 0;
    pub const DESCRIPTOR: i32 = 1;
    pub const PAGE: i32 = 2;
}
pub mod feature {
    pub const EPOLL_BASE: i32 = 201520;
    pub const EVENT_BASE: i32 = 191280;
    pub const FIFO_BASE: i32 = 324024;
    pub const INOTIFY_BASE: i32 = 326264;
    pub const LINKS: i32 = 2;
    pub const LOCK_BASE: i32 = 317616;
    pub const LOCK_LISTS: i32 = 8;
    pub const LOCK_WAIT_BASE: i32 = 321712;
    pub const MAX_EPOLLS: i32 = 64;
    pub const MAX_EVENTS: i32 = 128;
    pub const MAX_FIFOS: i32 = 32;
    pub const MAX_INOTIFY: i32 = 64;
    pub const MAX_LOCKS: i32 = 512;
    pub const MAX_SIGNAL_FILES: i32 = 64;
    pub const MAX_SOCKETS: i32 = 1024;
    pub const MAX_TIMERS: i32 = 64;
    pub const MAX_WATCHES: i32 = 2048;
    pub const MAX_WATCH_BLOCKS: i32 = 8;
    pub const NETWORK_BASE: i32 = 329347;
    pub const SIGNAL_BASE: i32 = 201008;
    pub const SOCKET_BASE: i32 = 234672;
    pub const TIMER_BASE: i32 = 200240;
    pub const WATCHING_BASE: i32 = 329080;
    pub const WATCH_BASE: i32 = 203952;
    pub const WATCH_LISTS: i32 = 256;
    pub const WATCH_LIST_BASE: i32 = 329091;
}
pub mod region {
    pub const APP_BASE: i32 = 329360;
    pub const APP_WORDS: i32 = 16;
    pub const MAX_APPS: i32 = 256;
    pub const MAX_MEMORY_MAPS: i32 = 1024;
    pub const MAX_MEMORY_OBJECTS: i32 = 1024;
    pub const MAX_PORTS: i32 = 256;
    pub const MAX_PROCESS_TIMERS: i32 = 128;
    pub const MAX_QUEUED_SIGNALS: i32 = 512;
    pub const MAX_SEMAPHORES: i32 = 256;
    pub const MEMORY_MAP_BASE: i32 = 362128;
    pub const MEMORY_MAP_WORDS: i32 = 16;
    pub const MEMORY_OBJECT_BASE: i32 = 345744;
    pub const MEMORY_OBJECT_WORDS: i32 = 16;
    pub const PORT_BASE: i32 = 384656;
    pub const PORT_WORDS: i32 = 8;
    pub const PROCESS_TIMER_BASE: i32 = 382608;
    pub const PROCESS_TIMER_WORDS: i32 = 16;
    pub const QUEUED_SIGNAL_BASE: i32 = 378512;
    pub const QUEUED_SIGNAL_WORDS: i32 = 8;
    pub const SEMAPHORE_BASE: i32 = 333456;
    pub const SEMAPHORE_WORDS: i32 = 48;
    pub const UNUSED_BASE: i32 = 386704;
}
pub mod device {
    pub const NULL: i32 = 259;
    pub const ZERO: i32 = 261;
    pub const FULL: i32 = 263;
    pub const RANDOM: i32 = 264;
    pub const URANDOM: i32 = 265;
    pub const TTY: i32 = 1280;
}
pub mod file_system {
    pub const PIPES: i32 = 1;
    pub const TERMINALS: i32 = 2;
    pub const OTHERS: i32 = 3;
    pub const FILES: i32 = 4;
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
    pub const NONBLOCK: i32 = 4;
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
pub mod wait_option {
    pub const NOHANG: i32 = 1;
    pub const STOPPED: i32 = 2;
    pub const EXITED: i32 = 4;
    pub const CONTINUED: i32 = 8;
    pub const NOWAIT: i32 = 16777216;
    pub const WUSAGE: i32 = 33554432;
}
pub mod wait_id {
    pub const ALL: i32 = 0;
    pub const PID: i32 = 1;
    pub const PGID: i32 = 2;
}
pub mod child_code {
    pub const SENT: i32 = 0;
    pub const EXITED: i32 = 1;
    pub const KILLED: i32 = 2;
    pub const STOPPED: i32 = 5;
    pub const CONTINUED: i32 = 6;
}
pub mod whence {
    pub const SET: i32 = 0;
    pub const CUR: i32 = 1;
    pub const END: i32 = 2;
}
pub mod set_time {
    pub const ATIME: i32 = 1;
    pub const ATIME_NOW: i32 = 2;
    pub const MTIME: i32 = 4;
    pub const MTIME_NOW: i32 = 8;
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
}
pub mod wire {
    pub const E2BIG: i32 = 1;
    pub const EACCES: i32 = 2;
    pub const EADDRINUSE: i32 = 3;
    pub const EAFNOSUPPORT: i32 = 5;
    pub const EAGAIN: i32 = 6;
    pub const EALREADY: i32 = 7;
    pub const EBADF: i32 = 8;
    pub const EBUSY: i32 = 10;
    pub const ECANCELED: i32 = 11;
    pub const ECHILD: i32 = 12;
    pub const ECONNREFUSED: i32 = 14;
    pub const ECONNRESET: i32 = 15;
    pub const EDEADLK: i32 = 16;
    pub const EEXIST: i32 = 20;
    pub const EFAULT: i32 = 21;
    pub const EFBIG: i32 = 22;
    pub const EHOSTUNREACH: i32 = 23;
    pub const EINPROGRESS: i32 = 26;
    pub const EINTR: i32 = 27;
    pub const EINVAL: i32 = 28;
    pub const EIO: i32 = 29;
    pub const EISDIR: i32 = 31;
    pub const ELOOP: i32 = 32;
    pub const EMFILE: i32 = 33;
    pub const ENAMETOOLONG: i32 = 37;
    pub const ENETUNREACH: i32 = 40;
    pub const ENFILE: i32 = 41;
    pub const ENOBUFS: i32 = 42;
    pub const ENODEV: i32 = 43;
    pub const ENOENT: i32 = 44;
    pub const ENOEXEC: i32 = 45;
    pub const ENOLCK: i32 = 46;
    pub const ENOMEM: i32 = 48;
    pub const ENOPROTOOPT: i32 = 50;
    pub const ENOSPC: i32 = 51;
    pub const ENOSYS: i32 = 52;
    pub const ENOTCONN: i32 = 53;
    pub const ENOTDIR: i32 = 54;
    pub const ENOTEMPTY: i32 = 55;
    pub const ENOTSOCK: i32 = 57;
    pub const ENOTSUP: i32 = 58;
    pub const ENOTTY: i32 = 59;
    pub const ENXIO: i32 = 60;
    pub const EOVERFLOW: i32 = 61;
    pub const EPERM: i32 = 63;
    pub const EPIPE: i32 = 64;
    pub const EPROTONOSUPPORT: i32 = 66;
    pub const ERANGE: i32 = 68;
    pub const ESPIPE: i32 = 70;
    pub const ESRCH: i32 = 71;
    pub const ETIMEDOUT: i32 = 73;
    pub const FT_CHAR: i32 = 2;
    pub const FT_DIR: i32 = 3;
    pub const FT_FILE: i32 = 4;
    pub const FT_SYMLINK: i32 = 7;
    pub const FT_UNKNOWN: i32 = 0;
    pub const MOST_PIECES: i32 = 1024;
    pub const PATH_MAX: i32 = 4096;
    pub const RIGHT_READ: i32 = 2;
    pub const RIGHT_WRITE: i32 = 64;
    pub const SUCCESS: i32 = 0;
    pub const WANT_END: i32 = 4;
    pub const FOLLOW: i32 = 1;
    pub const STAT_BYTES: i32 = 96;
    pub const MASK_BYTES: i32 = 8;
    pub const NO_DISPATCH: i32 = 256;
    pub const LIBC_CANCEL: i32 = 34;
}
pub mod answer {
    pub const DONE: i32 = 0;
    pub const NOT_YET: i32 = -65536;
    pub const FROM_DISK: i32 = -65537;
    pub const BUSY: i32 = -2147483647;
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
}
pub mod area {
    pub const STAGE: u32 = 384;
    pub const STAGE_BYTES: u32 = 8192;
    pub const WAKES: u32 = 90624;
    pub const WAKES_SYSTEM: u32 = 90752;
    pub const ANY_WAKES: u32 = 90756;
    pub const POSITION: u32 = 90760;
    pub const TEXT_END: u32 = 90768;
    pub const COUNT: u32 = 64;
    pub const PATH_BYTES: u32 = 4096;
    pub const LONGEST_PATH: u32 = 4095;
    pub const PATH_ROOM: u32 = 4160;
    pub const OUT: u32 = 0;
    pub const FENCE: u32 = 56;
    pub const NAME: u32 = 64;
    pub const PATHS: u32 = 384;
    pub const KEPT: u32 = 8704;
    pub const KEPT_BITS: u32 = 9;
    pub const KEPT_BYTES: u32 = 160;
    pub const BYTES: u32 = 90816;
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
    pub const WORDS: u32 = 160;
}
