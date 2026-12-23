// Made by layout.ts. Do not edit.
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
    pub const OBJECT: u32 = 12;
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
    pub const WRITER: u32 = 648;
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
pub mod futex {
    pub const NONE: i32 = 0;
    pub const WAITING: i32 = 1;
    pub const WOKEN: i32 = 2;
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
    pub const MODULE_WORDS: i32 = 147456;
    pub const MOST_BLOCKS: i32 = 1024;
    pub const MOST_PIPES: i32 = 1024;
    pub const MOST_PROCS: i32 = 1024;
    pub const NONE: i32 = -1;
    pub const OWNER_WORDS: i32 = 3;
    pub const PAGE_OWNER: i32 = 64;
    pub const PIPE_BASE: i32 = 32873;
    pub const PIPE_BUF: i32 = 4096;
    pub const PIPE_BYTES: i32 = 65536;
    pub const PROC_BASE: i32 = 338736;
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
}
pub mod head {
    pub const LOCK: u32 = 4;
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
pub mod load_state {
    pub const NONE: i32 = 0;
    pub const ASKED: i32 = 1;
    pub const DONE: i32 = 2;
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
pub mod kept_rows {
    pub const PROCS: i32 = 8;
    pub const FILES: i32 = 32;
    pub const PIPES: i32 = 8;
    pub const BLOCKS: i32 = 8;
    pub const TERMINALS: i32 = 4;
}
pub mod area {
    pub const WAKES: u32 = 90624;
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
pub mod store {
    pub const LOCK_OWNER: i32 = 1073741823;
    pub const LOCK_WAITERS: i32 = 1073741824;
    pub const COMPUTED: i32 = 1073741824;
    pub const ON_DISK: i32 = -2147483648;
    pub const LAST_FILE: i32 = 2147483646;
    pub const LAST_COOKIE: i32 = 2147483646;
    pub const BUCKET_NAMES: i32 = 64;
    pub const UNDO_PAIRS: i32 = 8192;
    pub const PERMISSIONS: i32 = 4095;
    pub const FIRST_VOLUME: i32 = 0;
    pub const ROOT_INO: i32 = 1;
    pub const DIRECT_PAGES: i32 = 7;
    pub const PAGE_BYTES: i32 = 4096;
    pub const FIRST_PROCESS_LOAD: i32 = 128;
}
