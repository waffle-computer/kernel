// Made by layout.ts. Do not edit.
pub mod global {
    pub const NEXT_PID: u32 = 64;
    pub const USES: u32 = 68;
    pub const FILE_HINT: u32 = 72;
    pub const DEMAND: u32 = 128;
    pub const STARVING: u32 = 132;
    pub const DEATHS: u32 = 192;
    pub const LOCKS_RECOVERED: u32 = 196;
    pub const UPDATES_UNDONE: u32 = 200;
    pub const WORDS_UNDONE: u32 = 204;
    pub const DISK_WAIT: u32 = 208;
    pub const PROCESS_LIMIT: u32 = 224;
    pub const DISK_DOING: u32 = 228;
    pub const WORDS: u32 = 256;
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
    pub const FDS: u32 = 128;
    pub const WORDS: u32 = 384;
}
pub mod file {
    pub const KIND: u32 = 0;
    pub const REFS: u32 = 4;
    pub const FLAGS: u32 = 8;
    pub const OBJECT: u32 = 12;
    pub const AUX: u32 = 16;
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
    pub const WRITE_WAIT: u32 = 48;
    pub const WORDS: u32 = 64;
}
pub mod worker {
    pub const STATE: u32 = 0;
    pub const WAKE: u32 = 4;
    pub const MODULES_LOW: u32 = 8;
    pub const MODULES_HIGH: u32 = 12;
    pub const USED: u32 = 16;
    pub const PAGES: u32 = 24;
    pub const DROPPED: u32 = 28;
    pub const MEMORIES: u32 = 32;
    pub const LOAD: u32 = 36;
    pub const DOING: u32 = 40;
    pub const WORDS: u32 = 64;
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
}
pub mod access {
    pub const READ: i32 = 1;
    pub const WRITE: i32 = 2;
}
pub mod kernel_errno {
    pub const ACCES: i32 = 2;
    pub const AGAIN: i32 = 6;
    pub const BADF: i32 = 8;
    pub const CHILD: i32 = 12;
    pub const FAULT: i32 = 21;
    pub const INTR: i32 = 27;
    pub const INVAL: i32 = 28;
    pub const ISDIR: i32 = 31;
    pub const MFILE: i32 = 33;
    pub const NFILE: i32 = 41;
    pub const NOENT: i32 = 44;
    pub const NOMEM: i32 = 48;
    pub const NOEXEC: i32 = 45;
    pub const NOSYS: i32 = 52;
    pub const NOTDIR: i32 = 54;
    pub const NOTTY: i32 = 59;
    pub const PIPE: i32 = 64;
    pub const ROFS: i32 = 69;
    pub const SPIPE: i32 = 70;
    pub const SRCH: i32 = 71;
}
pub mod signal {
    pub const INT: i32 = 2;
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
}
pub mod kernel {
    pub const BLOCK_BASE: i32 = 22592;
    pub const BLOCK_BYTES: i32 = 65536;
    pub const DATA_BASE: i32 = 131072;
    pub const DISK_OWNER: i32 = 65;
    pub const FD_CLOEXEC: i32 = 65536;
    pub const FD_FILE: i32 = 65535;
    pub const FD_PREOPEN: i32 = 131072;
    pub const FILE_ACCESS: i32 = 8;
    pub const FILE_BASE: i32 = 12352;
    pub const FILE_FLAGS: i32 = 255;
    pub const FILE_PATH_ONLY: i32 = 4096;
    pub const KERNEL_BYTES: i32 = 6422528;
    pub const MASK_WORDS: i32 = 4;
    pub const MAX_BLOCKS: i32 = 96;
    pub const MAX_FDS: i32 = 64;
    pub const MAX_FILES: i32 = 1024;
    pub const MAX_PIPES: i32 = 64;
    pub const MAX_PROCS: i32 = 128;
    pub const MAX_SIGNAL: i32 = 31;
    pub const MAX_TERMINALS: i32 = 16;
    pub const MAX_WORKERS: i32 = 64;
    pub const NONE: i32 = -1;
    pub const PAGE_OWNER: i32 = 64;
    pub const PIPE_BASE: i32 = 20544;
    pub const PIPE_BUF: i32 = 4096;
    pub const PIPE_BYTES: i32 = 65536;
    pub const PROC_BASE: i32 = 64;
    pub const TERMINAL_BASE: i32 = 22688;
    pub const TERMIOS_WORDS: i32 = 15;
    pub const WORD_BYTES: i32 = 4;
    pub const WORKER_BASE: i32 = 21568;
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
    pub const MOVED: u32 = 192;
    pub const RETIRED: u32 = 256;
    pub const LOADS: u32 = 1280;
    pub const WORDS: u32 = 9472;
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
    pub const COOKIE: u32 = 64;
    pub const PARENT: u32 = 68;
    pub const COUNT: u32 = 72;
    pub const AUX: u32 = 68;
    pub const DIRTY: u32 = 76;
    pub const FLOCK: u32 = 80;
    pub const SAVED: u32 = 84;
    pub const DIRECT: u32 = 88;
    pub const INDIRECT: u32 = 116;
    pub const DOUBLE: u32 = 120;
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
}
pub mod store_errno {
    pub const ACCES: i32 = 2;
    pub const AGAIN: i32 = 6;
    pub const BADF: i32 = 8;
    pub const BUSY: i32 = 10;
    pub const EXIST: i32 = 20;
    pub const INVAL: i32 = 28;
    pub const IO: i32 = 29;
    pub const ISDIR: i32 = 31;
    pub const LOOP: i32 = 32;
    pub const NAMETOOLONG: i32 = 37;
    pub const NFILE: i32 = 41;
    pub const NOENT: i32 = 44;
    pub const NOSPC: i32 = 51;
    pub const NOSYS: i32 = 52;
    pub const NOTDIR: i32 = 54;
    pub const NOTEMPTY: i32 = 55;
    pub const NOTSUP: i32 = 58;
    pub const PERM: i32 = 63;
}
pub mod area {
    pub const START: u32 = 6422528;
    pub const COUNT: u32 = 64;
    pub const PATH_BYTES: u32 = 4096;
    pub const LONGEST_PATH: u32 = 4095;
    pub const PATH_ROOM: u32 = 4160;
    pub const OUT: u32 = 0;
    pub const FENCE: u32 = 56;
    pub const STUCK: u32 = 60;
    pub const NAME: u32 = 64;
    pub const PATHS: u32 = 384;
    pub const KEPT: u32 = 8704;
    pub const KEPT_BITS: u32 = 9;
    pub const KEPT_BYTES: u32 = 160;
    pub const BYTES: u32 = 90624;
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
    pub const START: u32 = 12222464;
    pub const LOCK_OWNER: u32 = 1073741823;
    pub const LOCK_WAITERS: u32 = 1073741824;
    pub const INODES: u32 = 12330240;
    pub const DENTRIES: u32 = 12854528;
    pub const HANDLES: u32 = 13378816;
    pub const PAGE_TABLE: u32 = 13411584;
    pub const BUCKETS: u32 = 12297472;
    pub const UNDO: u32 = 12231936;
    pub const BUCKET_MASK: u32 = 8191;
    pub const MAX_INODES: u32 = 4096;
    pub const MAX_DENTRIES: u32 = 8192;
    pub const MAX_HANDLES: u32 = 1024;
    pub const ROOT_INO: u32 = 1;
    pub const DIRECT_PAGES: u32 = 7;
}
