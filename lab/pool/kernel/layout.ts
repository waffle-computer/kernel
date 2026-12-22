// The whole kernel is one fixed SharedArrayBuffer. Offsets are in 32-bit words.
export const WORD_BYTES = 4
export const BLOCK_BYTES = 65536
export const MAX_PROCS = 64
export const MAX_WORKERS = 64
/** The page takes the lock too, as one more owner. */
export const PAGE_OWNER = MAX_WORKERS
export const MAX_FDS = 64
export const MAX_FILES = 512
export const MAX_PIPES = 48
export const MAX_BLOCKS = 80
export const JOURNAL_WORDS = 512
export const NONE = -1

/** Global words. The lock has a cache line of its own. */
export enum G {
  Lock = 0,
  NextPid = 16,
  Uses = 17,
  Demand = 32,
  /** How many Workers cannot get a Wasm memory at the moment. */
  Starving = 33,
  Deaths = 48,
  LocksRecovered = 49,
  UpdatesUndone = 50,
  WordsUndone = 51,
  WORDS = 64,
}

/** One process. The wake word sits on its own cache line. */
export enum P {
  State = 0,
  Pid = 1,
  Parent = 2,
  Group = 3,
  Worker = 4,
  Status = 5,
  Kill = 6,
  Pending = 7,
  Blocked = 8,
  Caught = 9,
  Ignored = 10,
  Umask = 11,
  Job = 12,
  JobBlock = 13,
  JobModule = 14,
  JobValue = 15,
  Wake = 16,
  JobBytes = 17,
  JobArena = 18,
  JobFrom = 19,
  /** The mask to put back after `sigsuspend`, and whether one is running. */
  SavedMask = 20,
  Suspended = 21,
  Critical = 22,
  /** The child that ended last, for the handler's `siginfo`. */
  ChildPid = 23,
  ChildStatus = 24,
  NoChildWait = 25,
  Fds = 32,
  WORDS = 32 + MAX_FDS,
}
export enum ProcState {
  Free = 0,
  Ready = 1,
  Running = 2,
  Zombie = 3,
}
export enum Job {
  None = 0,
  /** Start `JobModule` with the arguments in `JobBlock`. */
  Exec = 1,
  /** Continue a captured image from the memory in `JobBlock`, with `JobValue` as fork's result. */
  Resume = 2,
}

/** An open file description. */
export enum F {
  Kind = 0,
  Refs = 1,
  Flags = 2,
  Object = 3,
  Offset = 4,
  WORDS = 8,
}
export enum FileKind {
  Free = 0,
  PipeRead = 1,
  PipeWrite = 2,
  Null = 3,
  Terminal = 4,
  Regular = 5,
  Directory = 6,
}

/** A pipe. Head and tail only grow. */
export enum I {
  State = 0,
  Readers = 1,
  Writers = 2,
  Head = 3,
  Tail = 4,
  Block = 5,
  ReadWaitLow = 6,
  ReadWaitHigh = 7,
  WriteWaitLow = 8,
  WriteWaitHigh = 9,
  /** Capacity, a power of two. */
  Bytes = 10,
  WORDS = 16,
}

export enum W {
  State = 0,
  Wake = 1,
  ModulesLow = 2,
  ModulesHigh = 3,
  Used = 4,
  Condemned = 5,
  /** Wasm pages the Worker can still reach, and pages it has let go since it started. */
  Pages = 6,
  Dropped = 7,
  /** How many memories those are. Chromium allows 125 per page. */
  Memories = 8,
  WORDS = 16,
}
export enum WorkerState {
  Off = 0,
  Idle = 1,
  Busy = 2,
  Dead = 3,
}

export const PROC_BASE = G.WORDS
export const FILE_BASE = PROC_BASE + MAX_PROCS * P.WORDS
export const PIPE_BASE = FILE_BASE + MAX_FILES * F.WORDS
export const WORKER_BASE = PIPE_BASE + MAX_PIPES * I.WORDS
export const BLOCK_BASE = WORKER_BASE + MAX_WORKERS * W.WORDS
export const JOURNAL_BASE = BLOCK_BASE + MAX_BLOCKS
const TABLE_WORDS = JOURNAL_BASE + (MAX_WORKERS + 1) * JOURNAL_WORDS
export const DATA_BASE = Math.ceil((TABLE_WORDS * WORD_BYTES) / BLOCK_BYTES) * BLOCK_BYTES
export const KERNEL_BYTES = DATA_BASE + MAX_BLOCKS * BLOCK_BYTES

/** A descriptor word: the file number plus one, and flags above it. */
export const FD_FILE = 0xffff
export const FD_CLOEXEC = 1 << 16
export const FD_PREOPEN = 1 << 17

/** An open file's flags word: descriptor flags below, the access mode above. */
export const FILE_ACCESS = 8
export const FILE_FLAGS = (1 << FILE_ACCESS) - 1
export enum Access {
  Read = 1,
  Write = 2,
}

/** Lock word: the owner plus one, and this bit when somebody may be asleep on it. */
export const LOCK_WAITERS = 1 << 30
export const LOCK_OWNER = LOCK_WAITERS - 1

export const PIPE_BYTES = BLOCK_BYTES
export const PIPE_BUF = 4096

/** Negative results are errnos. This one says the caller has to park and ask again. */
export const WOULD_BLOCK = -0x1_0000

/** WASI errno values. */
export enum Errno {
  ACCES = 2,
  AGAIN = 6,
  BADF = 8,
  CHILD = 12,
  FAULT = 21,
  INTR = 27,
  INVAL = 28,
  ISDIR = 31,
  MFILE = 33,
  NOENT = 44,
  NOMEM = 48,
  NOEXEC = 45,
  NOSYS = 52,
  NOTDIR = 54,
  NOTTY = 59,
  PIPE = 64,
  ROFS = 69,
  SPIPE = 70,
  SRCH = 71,
}
export enum Signal {
  KILL = 9,
  SEGV = 11,
  PIPE = 13,
  CHLD = 17,
  CONT = 18,
  STOP = 19,
  TSTP = 20,
  TTIN = 21,
  TTOU = 22,
  URG = 23,
  WINCH = 28,
}
/** The tables hold signals 1 to 31, each as the bit of its number. */
export const MAX_SIGNAL = 31
/** Exit status word: code in bits 8 to 15, or a signal number in the low 7 bits. */
export const exited = (code: number) => (code & 255) << 8
export const signaled = (signal: number) => signal
