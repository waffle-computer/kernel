/** Where the tables of this folder are, in the words that the kernel leaves to modules. */
import { LIST_WORDS, MODULE_BASE, MODULE_WORDS, MOST_PROCS } from "./layout.ts"

export const MAX_EVENTS = 128
export const MAX_TIMERS = 64
export const MAX_SIGNAL_FILES = 64
export const MAX_EPOLLS = 64
export const MAX_WATCHES = 2048

/** The first word of every row is 0 when it is free. */
export enum Event {
  State = 0,
  /** The counter, as two unsigned words. */
  Low = 1,
  High = 2,
  Semaphore = 3,
  ReadWait = 4,
  WriteWait = ReadWait + LIST_WORDS,
  WORDS = WriteWait + LIST_WORDS,
}
/** `Timer.Ticks` has room for so many. The next bit is for Rust, see `Ticks` in `ground/src/tables/events.rs`. */
export const MOST_TICKS = 2 ** 30 - 1
/** Nobody watches the clock for a timer. Whoever waits for one sleeps no longer than until its moment, and then finds it due. */
export enum Timer {
  State = 0,
  Clock = 1,
  /** Doubles in milliseconds: when it is due next, as `sharedNow` counts, or 0 when it is off, and its period or 0. */
  Due = 2,
  Period = 4,
  /** How often it was due and nobody has read it. */
  Ticks = 6,
  Wait = 7,
  /** An even number, for the doubles. */
  WORDS = Wait + LIST_WORDS,
}
export enum SignalFile {
  State = 0,
  /** Signals 1 to 31, each at the bit of its number. */
  Mask = 1,
  Wait = 2,
  WORDS = Wait + LIST_WORDS,
}
export enum Epoll {
  State = 0,
  /** Watches with something to tell, oldest first. */
  FirstReady = 1,
  LastReady = 2,
  /** Watches on files that become ready without anybody saying so. They are looked at each time. */
  Looked = 3,
  Count = 4,
  Wait = 5,
  WORDS = Wait + LIST_WORDS,
}
/** A lasting watch on one file. Rows are named by their number plus one, so 0 means none. */
export enum Watch {
  /** Its epoll plus one. */
  Epoll = 0,
  File = 1,
  Fd = 2,
  Events = 3,
  DataLow = 4,
  DataHigh = 5,
  /** Its neighbours in the list of those with something to tell, and whether it is there. */
  NextReady = 6,
  PreviousReady = 7,
  IsReady = 8,
  /** Up to two lists that it is on, each with the address of the list's first word and the neighbours there. */
  Links = 9,
  WORDS = Links + 6,
}
export enum Link {
  Head = 0,
  Next = 1,
  Previous = 2,
  WORDS = 3,
}
export const LINKS = 2
/**
 * A socket. A connected stream is two of the kernel's pipes, one for each direction, and a datagram socket has one
 * with records in it. So the bytes, the waits and the readiness are theirs.
 */
export enum Socket {
  /** A `SocketState`. */
  State = 0,
  Domain = 1,
  Type = 2,
  /** What it reads from and writes to, each a pipe's number plus one. */
  In = 3,
  Out = 4,
  /** `Shut` bits. */
  Shut = 5,
  /** An errno for the next call, or 0. */
  Error = 6,
  /** Ports that it has and talks to, or 0. On one computer the address is always the same one. */
  Port = 7,
  PeerPort = 8,
  /** The process that made its other side. */
  PeerPid = 9,
  /** For a name in the file system: the number of the file, which has the number of the socket. Others that listen have a number of their own. */
  Inode = 10,
  /** `Option` bits. */
  Options = 11,
  /** The bytes of its name after their length, or of the address of another computer that it talks to. */
  NameLength = 12,
  /** Connections that nobody has accepted: the first and the last, each a socket plus one, how many, and how many there may be. */
  First = 13,
  Last = 14,
  Next = 15,
  Queued = 16,
  Backlog = 17,
  /** The other side of a connection plus one, as long as it is there. */
  Peer = 18,
  /** How many milliseconds a call waits at most, or 0 for as long as it takes. */
  ReceiveLimit = 19,
  SendLimit = 20,
  /** Which of its programs that process ran then, as its `P.Executed`. It stays, whatever the process does later. */
  PeerImage = 21,
  /** The seconds of `SO_LINGER` plus one, or 0 when it is off. No close waits here, so it is only told. The core in TypeScript never sets it. */
  Linger = 22,
  /** Who waits for a connection, or for room among those that wait. */
  Wait = 23,
  Name = Wait + LIST_WORDS,
  /** Reserved TCP connections waiting for room in the accept queue. Each child uses Next. */
  PendingFirst = Name + 27,
  PendingLast = PendingFirst + 1,
  /** Which listener holds this client's reserved child. */
  PendingOn = PendingLast + 1,
  /** Blocking calls still waiting for the outcome of this attempt. */
  Connectors = PendingOn + 1,
  /** The socket's own attributes. A path bound to it has a separate inode. */
  Mode = Connectors + 1,
  Accessed = Mode + 1,
  Modified = Accessed + 2,
  Changed = Modified + 2,
  /** Open files that came with bytes in its `In` pipe: the first and the last, each a row of `PassedFile` plus one. */
  FirstPassed = Changed + 2,
  LastPassed = FirstPassed + 1,
  /** In how many of those rows it is itself. */
  InFlight = LastPassed + 1,
  /** How many sockets have it as their `Peer`. A closed one keeps its row and its name until the last of them lets go. */
  Peers = InFlight + 1,
  /** The user and the group beside `PeerPid`. A listener has its own in all three, for those that connect. */
  PeerUser = Peers + 1,
  PeerGroup = PeerUser + 1,
  /** An even number, for the times. */
  WORDS = PeerGroup + 1,
}
export const MAX_SOCKETS = 1024
/** What all sockets share. */
export enum Network {
  /** The number of the newest listener or gateway. None is used twice. */
  Number = 0,
  /** Counts up when a server begins or ends to listen, for the page. */
  Listeners = 1,
  /** Where the next search for a free port begins, or 0 before the first. */
  NextPort = 2,
  /** Files of messages that nobody can take any more. Whoever has the lock closes them before it gives the lock back. */
  FirstDropped = 3,
  LastDropped = 4,
  /** How many files are on their way, and how many of those are Unix sockets. */
  Passed = 5,
  SocketsPassed = 6,
  /** 1 when there may be a socket that only messages have, so somebody has to search for those. */
  SearchDue = 7,
  WORDS = 8,
}
/** An open file in a message over a Unix socket. It counts as one in `F.Refs`. The rows are at `PASSED_FILE_BASE`. */
export enum PassedFile {
  /** The open file plus one, or 0 when the row is free. */
  File = 0,
  /** The next one in the queue, a row plus one. */
  Next = 1,
  /** The first byte of its message in the pipe, and the one behind the last, as the pipe counts them. */
  From = 2,
  Until = 3,
  WORDS = 4,
}
/** The ports that a socket gets when it asks for none. */
export const FIRST_FREE_PORT = 32768
export const LAST_PORT = 65535
/** What stands before each datagram where it waits to be read. Its bytes follow, and then as many as a whole word needs. */
export enum Datagram {
  /** How many bytes it has, and from this bit on the port that it came from. */
  Length = 0,
  /** The domain that it came by, and from this bit on the process that sent it. */
  Domain = 1,
  WORDS = 2,
}
export const DATAGRAM_PORT_BIT = 16
export const DATAGRAM_PID_BIT = 4
/** By IPv4, and by IPv6, whose own head doesn't count. */
export const LONGEST_DATAGRAM = 65507
export const LONGEST_DATAGRAM6 = 65527
export enum Lock {
  /** Its `LockKind`, or 0. */
  Kind = 0,
  /** A process number or an open file. */
  Owner = 1,
  Inode = 2,
  Mode = 3,
  /** The first and the last byte, each as two unsigned words. */
  Start = 4,
  End = 6,
  WORDS = 8,
}
export const MAX_LOCKS = 512
/** One per process: who waits for a range, and the process that has it. */
export enum LockWait {
  Pid = 0,
  Blocker = 1,
  WORDS = 2,
}
/** Files share the lists of those who wait. */
export const LOCK_LISTS = 8
/** A FIFO that somebody has open. */
export enum Fifo {
  /** The number of its file, or 0. */
  Inode = 0,
  Pipe = 1,
  /** How often each end was opened. Whoever waits for the other end waits until its number has changed. */
  ReaderOpens = 2,
  WriterOpens = 3,
  WantReader = 4,
  WantWriter = WantReader + LIST_WORDS,
  WORDS = WantWriter + LIST_WORDS,
}
export const MAX_FIFOS = 32
/**
 * Somebody who hears of changes to files: a descriptor of `inotify`, or the page. What it has not read is in blocks that
 * exist only as long as there is something in them.
 */
export enum Inotify {
  /** An `InotifyState`. */
  State = 0,
  /** The block with the oldest record plus one, or 0, and where the record begins there. */
  First = 1,
  ReadAt = 2,
  /** The block with the newest one plus one, and where the next one goes. */
  Last = 3,
  WriteAt = 4,
  Blocks = 5,
  /** Where the newest record begins, or 0. It is in the last block. */
  Newest = 6,
  /** Something found no room. From then on nothing is noted, until the reader has read all and was told. */
  Lost = 7,
  /** The number of its newest watch. None is used twice. */
  Number = 8,
  /** The first of its watches. */
  Watches = 9,
  /** Counts up when there is something for the page. */
  PageWake = 10,
  Wait = 11,
  WORDS = Wait + LIST_WORDS,
}
export const MAX_INOTIFY = 256
/** One watch on one file. These rows are in blocks too, and are named by their number plus one. */
export enum FileWatch {
  /** Its `Inotify` plus one, or 0 when the row is free. */
  Owner = 0,
  Number = 1,
  Inode = 2,
  Mask = 3,
  /** The next one whose file is in the same list. */
  NextHere = 4,
  /** The next one of the same owner, or the next free row. */
  Next = 5,
  WORDS = 8,
}
/** What all watches on files share. */
export enum Watching {
  Free = 0,
  /** Rows from here on were never used. */
  High = 1,
  Count = 2,
  /** The block with the last names of files that somebody has open, plus one, or 0. Only Rust writes it. */
  Names = 3,
  /** Blocks with rows, each plus one. */
  Blocks = 4,
  WORDS = Blocks + 8,
}
export const MAX_WATCH_BLOCKS = Watching.WORDS - Watching.Blocks
/** Lists of watches, by the number of the file. */
export const WATCH_LISTS = 256

/** A command or app that the page has started: its first process and all that came of it, see `combined/kernel/apps.ts`. */
export enum App {
  /** The number of its first process, which is its own number too. */
  First = 0,
  /** The process that started it, which hears when the last one has ended. */
  Owner = 1,
  /** How many of its processes have not ended. */
  Left = 2,
  /** 1 until its first program runs. */
  Begins = 3,
  /** The rest is for its limits, and for what it may use. */
  WORDS = 16,
}
export const MAX_APPS = 256
/** What somebody who has a descriptor for a process has heard of it. */
export enum Life {
  /** The row is free. */
  None = 0,
  Runs = 1,
  /** It has ended, and its parent can still ask how. */
  Ended = 2,
  Gone = 3,
}
/** An open file that stands for a process, see `process-files.ts`. */
export enum ProcessFile {
  /** A `Life`. */
  Life = 0,
  Pid = 1,
  Wait = 2,
  WORDS = Wait + LIST_WORDS,
}
export const MAX_PROCESS_FILES = 64

export const EVENT_BASE = MODULE_BASE
/** Doubles stand at even words. */
export const TIMER_BASE = (EVENT_BASE + MAX_EVENTS * Event.WORDS + 1) & ~1
export const SIGNAL_BASE = TIMER_BASE + MAX_TIMERS * Timer.WORDS
export const EPOLL_BASE = SIGNAL_BASE + MAX_SIGNAL_FILES * SignalFile.WORDS
export const WATCH_BASE = EPOLL_BASE + MAX_EPOLLS * Epoll.WORDS
/** For the tables of sockets. */
export const SOCKET_BASE = WATCH_BASE + MAX_WATCHES * Watch.WORDS
export const LOCK_BASE = SOCKET_BASE + MAX_SOCKETS * Socket.WORDS
/** Behind these are the lists. */
export const LOCK_WAIT_BASE = LOCK_BASE + MAX_LOCKS * Lock.WORDS
export const FIFO_BASE = LOCK_WAIT_BASE + MOST_PROCS * LockWait.WORDS + LOCK_LISTS * LIST_WORDS
export const INOTIFY_BASE = FIFO_BASE + MAX_FIFOS * Fifo.WORDS
export const WATCHING_BASE = INOTIFY_BASE + MAX_INOTIFY * Inotify.WORDS
export const WATCH_LIST_BASE = WATCHING_BASE + Watching.WORDS
export const NETWORK_BASE = WATCH_LIST_BASE + WATCH_LISTS
/** Each row has a cache line of its own. */
export const APP_BASE = (NETWORK_BASE + Network.WORDS + 15) & ~15
export const PROCESS_FILE_BASE = APP_BASE + MAX_APPS * App.WORDS
/** How many of them there are, so that a process that ends looks at the rows only then. */
export const PROCESS_FILES_OPEN = PROCESS_FILE_BASE + MAX_PROCESS_FILES * ProcessFile.WORDS
if (PROCESS_FILES_OPEN >= MODULE_BASE + MODULE_WORDS)
  throw new RangeError("the tables of modules are too small")
