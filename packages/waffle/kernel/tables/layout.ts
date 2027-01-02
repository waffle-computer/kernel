// The kernel's tables, at the start of the shared memory. Offsets are in 32-bit words. The lock and the undo log
// are the store's, which follows, because one change may be in both.
export const WORD_BYTES = 4
export const BLOCK_BYTES = 65536
/**
 * The most that a page may choose when it starts, see `Sizes` in `memory.ts`. The rows of processes come last, so only
 * the bytes behind the tables move with the choice, and all other tables have fixed places with room for the most. Rows
 * that nobody ever used cost no memory: the system gives a page of it to what is written.
 */
export const MOST_PROCS = 1024
export const MOST_PIPES = 1024
export const MOST_BLOCKS = 1024
/** Words of a bit mask with one bit per process. */
export const MASK_WORDS = MOST_PROCS / 32
/**
 * A list of who waits for something: one bit per process, and then the first of the lasting watches that `epoll`
 * keeps there, or 0.
 */
export const LIST_WORDS = MASK_WORDS + 1
export const MAX_WORKERS = 64
/** The number of the Worker that answers all lanes. It takes no processes. */
export const LANES = MAX_WORKERS - 1
/** The page and the disk Worker take the lock too, as two more owners. */
export const PAGE_OWNER = MAX_WORKERS
export const DISK_OWNER = MAX_WORKERS + 1
/** As many as Linux allows a process at first. */
export const MAX_FDS = 1024
/** What a process can have limits of, by the numbers of `setrlimit`, and the words for each. */
export const LIMITS = 16
const LIMIT_WORDS = 4
/** Beside a limit of descriptors, so that it can be 0. */
export const LIMIT_IS_SET = 1 << 16
export const MAX_FILES = 4096
/** In `F.Aux` of an open file of `/proc`: its text has been read to the end. Above 0 it is the block with the text, plus 1. */
export const TEXT_OVER = -1
/** The tag of a block with the text of the open file 0. It is above all other tags. */
export const TEXT_TAG = 1 << 16
export const MAX_TERMINALS = 32
/** Programs of the system image. All others are read from their files. */
export const MAX_PROGRAMS = 1024
/** Shared Wasm memories for programs with threads. An engine may never give one back, so they are used again. */
export const MAX_MEMORIES = 32
/**
 * Threads of one process beside its first. Each has a row of the process table, so this is only here so that one program can't take
 * them all, as `max_threads_per_proc` is in FreeBSD. A page has room for two programs with so many, see `kernelLayout`.
 */
export const MAX_THREADS = 128
/**
 * What only the page may take when programs have taken everything else, so that it can still start one that ends them.
 * FreeBSD keeps its last ten processes for the superuser in the same way.
 */
export const Kept = {
  /** The page takes two for each program that it starts. */
  Procs: 8,
  Files: 32,
  Pipes: 8,
  Blocks: 8,
  /** Linux keeps the last ones back in the same way (`kernel.pty.reserve`). */
  Terminals: 4,
} as const
export const NONE = -1
export const ROOT_UID = 0
/** The user and the group that Waffle's libc gives every program. */
export const USER = 1000
/** The Worker that the page starts first and programs through. It stays as long as the page. */
export const HOME = 0
/** The first process number, and the last one. `/proc` has room for so many between `COMPUTED` and the end of a word. */
export const FIRST_PID = 2
export const LAST_PID = 0x7ffff

/** Global words. */
export enum G {
  NextPid = 16,
  Uses = 17,
  /** Where to look first for a free row of an open file. It may be wrong. */
  FileHint = 18,
  /** When the system began, as `sharedNow` counts, a double. The wall clock can be set, so nobody may measure from that. */
  Began = 20,
  /** How many pages the memories of programs with threads may become together, plus one, or 0 without a limit. The page changes it. */
  MemoryLimit = 22,
  /** Where the core has first found the tables broken, see `BrokenWord`. It is in no change, so none takes it back. */
  Broken = 23,
  /**
   * How many Workers the page has ended that are still there, each with the memory of its program. Only those of programs with an
   * adapter: Chromium lets one that sleeps or computes go on for two seconds. Only the page changes it.
   */
  Leaving = 24,
  /** How many blocks are taken. */
  Blocks = 25,
  /** Where to look first for a free pipe. It may be wrong. */
  PipeHint = 26,
  /** Highest row number used for a mapped file part, or 0 before the first one. */
  PartHigh = 27,
  Demand = 32,
  Deaths = 48,
  LocksRecovered = 49,
  UpdatesUndone = 50,
  WordsUndone = 51,
  /** Process number 1, as a row number plus one. A page that only runs programs has none. */
  First = 52,
  /** Why the system is over, an `Over`, how process number 1 ended, and the word that wakes the page then and whenever somebody leaves. */
  Over = 53,
  OverStatus = 54,
  OverWake = 55,
  /** How many processes may exist outside Worker 0, or 0. Without JSPI each may need a Worker of its own. */
  ProcessLimit = 56,
  /** What the disk Worker is doing, see `Doing`. */
  DiskDoing = 57,
  /** How many processes wait in the queue for a Worker. */
  Queued = 58,
  /** How many more Workers may come: those that the page is starting, and those that it could start. */
  Room = 59,
  /** How many processes are stopped. */
  Stopped = 60,
  /** Things that the page left for whoever has the lock next, one bit per terminal. */
  Notes = 61,
  /** Terminals with output that the page has not looked for yet, and the word that wakes it. */
  Screens = 62,
  ScreenWake = 63,
  /** How many locks on files there are. */
  Locks = 64,
  /** 1 once the numbers of processes have begun again, so that the next one may still be taken. */
  PidsAgain = 65,
  /** From this row on, no process has one. */
  ProcHigh = 66,
  /** The last `F.Mark` that was given. */
  Marks = 67,
  /** How often a Worker found that all programs have what they may, and asked the others for what they only keep. */
  Starving = 68,
  /** The same when its engine had no memory. */
  Exhausted = 69,
  /** From this row on, there has never been a `signalfd`. */
  SignalFileHigh = 70,
  /** The longest idle time that `/proc` has told anybody, in ticks. */
  Idle = 71,
  /** Who waits for the disk Worker. */
  DiskWait = 72,
  /** Up to when the load averages of `/proc` count, in ticks, and for how many milliseconds programs had run by then. */
  LoadAt = DiskWait + LIST_WORDS,
  LoadRan = LoadAt + 1,
  /** Those of the last minute, of five and of fifteen. The low 11 bits are behind the point. */
  LoadOne = LoadAt + 2,
  LoadFive = LoadAt + 3,
  LoadFifteen = LoadAt + 4,
  WORDS = LoadAt + 5,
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
  /** The open directory it works in, as a file number plus one. */
  Cwd = 26,
  /** Its terminal, plus one. */
  Terminal = 27,
  /** Soft and hard limit of descriptors, with `LIMIT_IS_SET` beside them. Zero stands for `MAX_FDS`. */
  FileLimit = 28,
  FileLimitHard = 29,
  /** For whom it opens, looks up and makes files. */
  Uid = 30,
  Gid = 31,
  /**
   * The row of its process, which is the row itself for a process's first thread. A thread has a row of its own for
   * what it waits for, its signal mask and the signals sent to it alone. All else is in the row of its process.
   */
  Home = 32,
  /** Its number inside its process, `MAIN_THREAD` or higher. */
  Thread = 33,
  /** The next thread of the process, as a row number plus one. The list begins in the row of the process. */
  NextThread = 34,
  /** For a process: how many threads it has beside the first, and the highest number it gave one. */
  Threads = 35,
  LastThread = 36,
  /** Signals for the whole process, which wait for a thread that takes them. Used once it has a second thread. */
  Shared = 37,
  /** How the process ends when its threads have left, plus one, and which have left, see `Left`. */
  Exit = 38,
  FirstLeft = 39,
  /** The `Job` that the process goes on with instead of ending: another program. */
  After = 40,
  /** Its shared memory, as a row number plus one. */
  Memory = 41,
  /** What a thread waits for in that memory: a `Futex`, the address, and when it came. */
  Futex = 42,
  FutexAt = 43,
  FutexTurn = 44,
  /** For a process: how many of its threads wait that way, and how often one began to. */
  Waiters = 45,
  Turns = 46,
  /** For a process: its threads may not go on, because one is copying its memory. */
  Still = 47,
  /** The thread runs code of its program, or may begin to. Kept only by Workers in which a program can suspend. */
  Active = 48,
  /** How long its program has run, in units of 0.01 ms, and for a process the same of its threads that have left. */
  Cpu = 49,
  CpuPast = 50,
  /** The open file that a call of this thread uses, as a row number plus one. Another thread may close it meanwhile. See also `UsesToo`. */
  Uses = 51,
  Session = 52,
  /** The signal that stopped it, or 0. */
  Stopped = 53,
  /** What `waitid` has not told its parent yet, and the signal that did it. */
  News = 54,
  NewsSignal = 55,
  /** It does not want SIGCHLD when a child stops. */
  NoChildStop = 56,
  /**
   * How many programs it has begun: 1 for the first one, and one more for each `exec`. A child of `fork` has 0 until it calls `exec`.
   * Until then its parent can move it to another group. The page calls this number the generation of its image.
   */
  Executed = 57,
  /** From this descriptor on, all are free and their words are 0, also in a row that nobody has. */
  FdHigh = 58,
  /** It is no program but the page's own agent, which may take the last rows, see `Kept`. */
  IsPage = 59,
  /** Who takes its connections to other computers: the number of a gateway, or 0. Its children get the same. */
  Gateway = 60,
  /** The one Worker that may start the program it goes on with, plus one, or 0 for any that can. */
  AfterIn = 61,
  /** The second open file of a call that uses two, as `rename` does with its directories. */
  UsesToo = 62,
  /**
   * The open file from which it starts its next program, as a row number plus one, until that is read. A program with threads
   * keeps it, for those that start in other Workers. No descriptor leads to it.
   */
  Program = 63,
  /** The Worker in which it ran, plus one, while that one was told to stop and may still write here. Until then nobody gets this row, see `condemn`. */
  HeldBy = 64,
  /** How long the children that it has collected have run, and those that they had collected, in units of 0.01 ms. */
  CpuChildren = 65,
  /** The size of its memory when it last waited or its slice was over, in Wasm pages. */
  Pages = 66,
  /** The command or app that it belongs to, as a row number plus one, or 0. Its children get the same. See `App`. */
  App = 67,
  /** The signal mask of the program that it goes on with. `Blocked` stays that of the first thread, which may still change it until it has left. */
  AfterMask = 68,
  /** The alarm of the process, see `alarms.rs`: the thread that sees to it, as a row number plus one, or 0 if none is set. */
  AlarmBy = 69,
  /** When it rings, on the clock that all Workers share, and how long after that it rings again, or 0. Both are doubles. */
  AlarmAt = 70,
  AlarmEvery = 72,
  /** When its `read` on a terminal gives up, two words: a moment on the clock of `kernel/clock.ts`, or 0. */
  TtyUntil = 74,
  /** How far its `read` or `write` on a terminal has come, or 0 for none, see `TtyCall`. */
  TtyCall = 76,
  /** An open file, as a row number plus one, that no descriptor of this process has any more and that is still to be closed, see `put_descriptor` in `ends.rs`. */
  Closing = 77,
  /** The wake word with which it went to sleep, see `asleepAt`, or 0 while it runs or waits for its turn. Only `/proc` asks. */
  Asleep = 78,
  /** The memory file of a shared futex, plus one. Zero for a private wait. */
  FutexIn = 79,
  /** The signal that a thread has taken for its process until the handler begins, or 0. When it leaves before, the next program gets it. */
  Taken = 80,
  /** Which of its limits the process has set, a bit each. The others are as every process begins with them. */
  Limits = 81,
  /** How long the thread had run that called `exec`, until its program goes on as the first thread. */
  ExecCpu = 82,
  /** What the words of the four times above have no room for, a byte each in the order of `LongTime`, see `long-times.ts`. */
  LongTimes = 85,
  /** For a thread that is about to start: which contents of the file `Program` its process runs, as their `Time.CONTENTS`, in two words. */
  Version = 86,
  /** For a process: how often it was stopped. A call that waits looks at it, for a stop may have cut its wait short. */
  Stops = 89,
  /** For a process: the shared memory in which it goes on or begins its next program, as a row number plus one, see `MemoryState.Kept`. */
  KeptMemory = 90,
  /**
   * The inode whose length a call of this thread changes in several steps, or 0. It counts as open meanwhile. Above 0 a `truncate` by
   * name cuts it. Below 0 a resize has charged pages behind its end.
   */
  Cuts = 91,
  /** The wait list of this thread's blocking file call, or zero between calls. */
  WaitList = 92,
  /** Whether the thread is counted in its memory for the turn that it has entered: 0 when it is out, 1 at an even turn, 2 at an odd one. */
  InTurn = 93,
  /**
   * Milliseconds saved by the first partial stream send or WAITALL receive on this thread. Only later steps of that
   * call use it. Zero allows an unlimited wait and all bits set forbid waiting. Between calls the word has no meaning.
   * Waffle keeps the first timeout for every stream send, as Linux does for TCP, while Linux rereads it for Unix streams.
   */
  SocketLimit = 94,
  /**
   * For a thread: signals to its whole group, or to all processes, that a child gets as well. While `Critical` is above 0 these are all
   * that have come since it began. Otherwise only a stop counts that still holds, and when `Critical` begins what still waits in `Shared`.
   */
  Meanwhile = 95,
  /**
   * Behind the others, so that a process that has few open files needs no more than the start of its row. A multiple of 16, for the
   * processor's cache, and so is the length: otherwise two processes in different Workers would write to one cache line. Between
   * `Stops` and this is room for more fields. Word 88 is reserved for a thread that has a memory of its own, not that of its process.
   */
  Fds = 96,
  /** Soft and hard, 64 bits each, for what `Limits` has a bit of. Of the others they mean nothing. That of descriptors is above. */
  LimitPairs = Fds + MAX_FDS,
  WORDS = LimitPairs + LIMITS * LIMIT_WORDS,
}
/** What `P.Asleep` says when it went to sleep at this wake word. Whoever wakes it changes that word, and then this is wrong. */
export const asleepAt = (wake: number): number => (wake << 1) | 1
/** What a process may not give to new files, until it says otherwise. */
export const FIRST_UMASK = 0o22
/** The number of a process's first thread. */
export const MAIN_THREAD = 1
/** In `P.Kill`, above all signals: the thread has to go, because its process ends or runs another program. */
export const LEAVING = 0x100
/** The status of a thread that ended by itself. Its process goes on. */
export const THREAD_OVER = -1
export enum Left {
  /** The first thread has not. */
  Nobody = 0,
  FirstThread = 1,
  /**
   * No thread is left, and whoever took the last one away ends the process or begins its next program. That takes several changes, all
   * with the lock. Whoever finds this at the start of a call goes on with it, because somebody was cut off.
   */
  AllThreads = 2,
}
export enum Futex {
  None = 0,
  Waiting = 1,
  Woken = 2,
}
export enum ChildNews {
  NONE = 0,
  STOPPED = 1,
  CONTINUED = 2,
  /** It was told to stop, and one of its threads still runs. Its parent hears of it when none does. */
  STOPPING = 3,
}
export enum ProcState {
  Free = 0,
  Ready = 1,
  Running = 2,
  Zombie = 3,
}
export enum Job {
  None = 0,
  /** Start `JobModule` with the arguments in `JobBlock`. Without a module, the program is in the open file `P.Program`. */
  Exec = 1,
  /** Continue a captured image from the memory in `JobBlock`, with `JobValue` as fork's result. */
  Resume = 2,
  /** Start a thread with the argument `JobValue`, in the memory `JobFrom`. */
  Thread = 3,
  /** `Resume` for a stack that may need any copy of the program's functions, not only the usual ones. */
  ResumeWhole = 4,
  /** Start what a request of the page names, see `start_for` in `apps.rs`. Whoever takes it looks the program up, as `exec` does. */
  Begin = 5,
}

/** An open file description. */
export enum F {
  Kind = 0,
  Refs = 1,
  Flags = 2,
  /**
   * What it is open on: a pipe, a terminal, or a handle of the file store. For a file in a folder of the computer that nobody has any
   * more, the next one of which its Worker has not told the host yet, plus one.
   */
  Target = 3,
  /** A device number, or the number of a program in the system image plus one. */
  Aux = 4,
  /** How many lasting watches there are on it. */
  Watches = 5,
  /**
   * For the module that looks after this kind of file. A file in a folder of the computer has what `FolderFile` says, and once nobody
   * has it any more, `~` of the Worker that has to tell the host so. Its row is free after that.
   */
  Own = 6,
  /** A number that no other open file had or will have, for one that had to be told from the others, and otherwise 0. */
  Mark = 7,
  WORDS = 8,
  /** Who made it, for a pipe or a socket. Those have neither of the two things that these words are for otherwise. */
  Uid = Aux,
  Gid = Own,
}
export enum FileKind {
  Free = 0,
  PipeRead = 1,
  PipeWrite = 2,
  /** From here on, `Target` is a handle of the file store. */
  Regular = 5,
  Directory = 6,
  Device = 7,
  /** A file whose bytes are in the system image. */
  Image = 8,
  /** A file of `/proc`, see `proc/mod.rs`. */
  Computed = 9,
}
/** Kinds from here on belong to modules beside the kernel, see `FileType`. */
export const FIRST_ADDED_KIND = 16
export const isStored = (kind: FileKind): boolean =>
  kind >= FileKind.Regular && kind < FIRST_ADDED_KIND

/**
 * A pipe. Head and tail only grow. Every pipe has a small ring of its own, which is there without asking. A pipe that
 * has to hold more gets a block, as long as there are some, and one that is empty gives it back when others need it.
 */
export enum I {
  State = 0,
  Readers = 1,
  Writers = 2,
  Head = 3,
  Tail = 4,
  /** The block with its bytes, or `NONE` while they are in its small ring. */
  Block = 5,
  /** Capacity, a power of two. */
  Bytes = 6,
  /** The least room that a waiting writer needs, or 0 when none waits. */
  Need = 7,
  /**
   * Who is copying bytes from here without the lock, one more than its number, or 0. Whoever takes bytes out meanwhile makes it 0.
   */
  Shown = 8,
  /** One plus the slot that opens a deferred source on the first request, or zero. */
  Source = 9,
  /** Who waits for bytes, and for room. */
  ReadWait = Source + 1,
  WriteWait = ReadWait + LIST_WORDS,
  /** Both open ends of an anonymous pipe have the same times and mode. Times take two aligned words each. */
  Accessed = WriteWait + LIST_WORDS,
  Modified = Accessed + 2,
  Changed = Modified + 2,
  Mode = Changed + 2,
  WORDS = Mode + 2,
}

/** A terminal: two pipes to whoever draws it, and what `ioctl` reads and writes. */
export enum T {
  /** 1 when in use. */
  State = 0,
  Foreground = 3,
  Rows = 4,
  Columns = 5,
  Termios = 8,
  /** From here on, words of the module that follows the terminal's rules. */
  Rules = 32,
  /** It has three lists of who waits. */
  WORDS = 84 + 3 * MASK_WORDS,
}

/** No start of a Worker, see `W.Birth`. */
export const NO_BIRTH = 0
export enum W {
  State = 0,
  Wake = 1,
  Used = 2,
  /** Which start of this number may touch the tables, or `NO_BIRTH`. */
  Birth = 3,
  /** Wasm pages the Worker can still reach, and pages it has let go since it started. */
  Pages = 4,
  Dropped = 5,
  /** How many memories those are. A page of Chromium may have 125, and WebKit has few places where one is fast. */
  Memories = 6,
  /** Processes that live there, for the choice of the least loaded one. */
  Load = 7,
  /** What it is doing, see `Doing`. */
  Doing = 8,
  /** How many of its processes run or could run. */
  Active = 9,
  /** 1 while a program computes there in the background beside one that may start others. */
  Spare = 10,
  /** Processes there that other Workers have woken since it last looked, a bit each. */
  Woken = 11,
  /** Milliseconds for which programs have run there, also before the last start of this number. */
  Ran = Woken + MASK_WORDS + 1,
  WORDS = Ran + 1,
}
/** What a Worker can do with a program of the image. Each is a mask with a bit per program. */
export enum Knows {
  /** Start it, or a thread of it. */
  Start = 0,
  /** Go on with a forked process of it. */
  Forks = 1,
  /** The same, with every copy that such a process can need. */
  AllForks = 2,
  KINDS = 3,
}
export const PROGRAM_WORDS = MAX_PROGRAMS / 32
/** A shared memory. */
export enum M {
  State = 0,
  /** How much of it the program has, in pages. The memory itself may be larger. */
  Pages = 1,
  Maximum = 2,
  /** The Workers that have it, one bit each. */
  Known = 3,
  /** Workers that were told to stop and may still write into it, one bit each. */
  Lost = 5,
  /** How many pages the memory itself has, or 0 until a Worker has made it. The few that `settled.ts` adds in WebKit are not among them. */
  Size = 7,
  /**
   * How many pages count for it, for all that may take memory: `Size`, and what is kept for whoever gets it, with the pages of its
   * tables. In one word, because those who add these up take no lock, and what is kept becomes a part of the memory meanwhile.
   */
  Counts = 8,
  /** The current turn, the two words of its thread counts, and whether a writer was lost. */
  Turn = 9,
  In = 10,
  InNext = 11,
  Torn = 12,
  /** Where the program keeps its store notes. */
  Notes = 13,
  /** Its first mapping, plus one. */
  Maps = 14,
  WORDS = 16,
}
export enum MemoryState {
  None = 0,
  Free = 1,
  Used = 2,
  /**
   * It belongs to a process that has no program in it yet, see `P.KeptMemory`. All that it needs there counts already, so nobody else
   * can take that. Often no Worker has made the memory yet: no engine surely gives one back, and most of these are not needed.
   */
  Kept = 3,
}

/** Where a Worker is, for a report about one that never comes back. Only the engine calls that can take long. */
export enum Doing {
  Other = 0,
  Sleep = 1,
  NewMemory = 2,
  NewInstance = 3,
  NewCompanion = 4,
  Load = 5,
  Commit = 6,
  /** A test made it stand still, see `core/mishap.ts`. */
  Stuck = 7,
  Write = 8,
  Flush = 9,
}
export enum WorkerState {
  Off = 0,
  Idle = 1,
  Busy = 2,
  Dead = 3,
}

export const FILE_BASE = G.WORDS
export const PIPE_BASE = FILE_BASE + MAX_FILES * F.WORDS
export const WORKER_BASE = PIPE_BASE + MOST_PIPES * I.WORDS
export const BLOCK_BASE = WORKER_BASE + MAX_WORKERS * W.WORDS
export const TERMINAL_BASE = BLOCK_BASE + MOST_BLOCKS
export const MEMORY_BASE = TERMINAL_BASE + MAX_TERMINALS * T.WORDS
/** When each process was last sent to other Workers, in milliseconds. Workers agree on the time only roughly. */
export const QUEUE_BASE = MEMORY_BASE + MAX_MEMORIES * M.WORDS
/** For each Worker what it knows, see `Knows`. Apart from the rows of the Workers, which somebody goes through again and again. */
export const KNOWN_BASE = QUEUE_BASE + MOST_PROCS
export const KNOWN_WORDS = Knows.KINDS * PROGRAM_WORDS
/** What each process runs, see `commands.ts`. This and the tables behind it hold numbers of 64 bits, which need an even place. */
export const COMMAND_BASE = Math.ceil((KNOWN_BASE + MAX_WORKERS * KNOWN_WORDS) / 16) * 16
export const COMMAND_WORDS = 64
/** Tables of modules beside the kernel, and room for those of features to come, see `kernel/core/regions.ts`. */
export const MODULE_BASE = COMMAND_BASE + MOST_PROCS * COMMAND_WORDS
export const MODULE_WORDS = 58 << 12
/** On a cache line of its own, as each row is. */
export const PROC_BASE = Math.ceil((MODULE_BASE + MODULE_WORDS) / 16) * 16
/** The small rings of all pipes, in bytes. The system gives memory to those that were ever used. */
export const SMALL_PIPE_BYTES = 4096
/** Pipes and unread events leave so many blocks to those who can't do with less, as the arguments of a program. */
export const KEPT_BLOCKS = 16 + Kept.Blocks

/** A descriptor word: the file number plus one, and flags above it. */
export const FD_FILE = 0xffff
export const FD_CLOEXEC = 1 << 16
export const FD_PREOPEN = 1 << 17

/** An open file's flags word: descriptor flags below, the access mode above. */
export const FILE_ACCESS = 8
export const FILE_FLAGS = (1 << FILE_ACCESS) - 1
/** Opened with `O_PATH`: only good for names. */
export const FILE_PATH_ONLY = 1 << 12
export enum Access {
  Read = 1,
  Write = 2,
}

export const PIPE_BYTES = BLOCK_BYTES
export const PIPE_BUF = 4096

/** Negative results are errnos. This one says the caller has to park and ask again. */
export const WOULD_BLOCK = -0x1_0000

/** WASI errno values. */
export enum Errno {
  ACCES = 2,
  AGAIN = 6,
  BADF = 8,
  BUSY = 10,
  CHILD = 12,
  EXIST = 20,
  FAULT = 21,
  INTR = 27,
  INVAL = 28,
  IO = 29,
  ISDIR = 31,
  LOOP = 32,
  MFILE = 33,
  NFILE = 41,
  NOENT = 44,
  NOMEM = 48,
  NOSPC = 51,
  NOEXEC = 45,
  NOSYS = 52,
  NOTDIR = 54,
  NOTTY = 59,
  PERM = 63,
  PIPE = 64,
  ROFS = 69,
  SPIPE = 70,
  SRCH = 71,
}
export enum Signal {
  HUP = 1,
  INT = 2,
  QUIT = 3,
  ILL = 4,
  TRAP = 5,
  BUS = 7,
  FPE = 8,
  KILL = 9,
  SEGV = 11,
  PIPE = 13,
  ALRM = 14,
  CHLD = 17,
  CONT = 18,
  STOP = 19,
  TSTP = 20,
  TTIN = 21,
  TTOU = 22,
  URG = 23,
  WINCH = 28,
  /** What `pthread_cancel` sends. It has the one bit that is left, because `1 << 32` is 1. */
  CANCEL = 32,
  SYS = 31,
}
/** The tables hold signals 1 to 31, each as the bit of its number, and `Signal.CANCEL`. */
export const MAX_SIGNAL = 31
/** Exit status word: code in bits 8 to 15, or a signal number in the low 7 bits. */
export const exited = (code: number) => (code & 255) << 8
export const signaled = (signal: number) => signal
export const wasSignaled = (status: number) => (status & 127) !== 0
