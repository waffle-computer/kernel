/**
 * What the core's module, the module beside each program and the JavaScript around them say to each other. Nothing else is in
 * this file, so that the list of numbers for Rust can read it, see `tooling/kernel-numbers.ts`.
 */

/** What `G.Broken` says: the place in the low byte, a `ground::Place`, and above it the row, or 0 when it is no row's fault. */
export const BrokenWord = { NONE: 0, PLACE_BITS: 8, PLACE_MASK: 0xff } as const

/**
 * What a call of the module answers. 0 or more is its result, and a small negative number is an errno. These are neither.
 * The call has changed nothing then, so it can be made again as it was.
 */
export const Answer = {
  DONE: 0,
  /** The caller has to wait until its wake word is no longer the one that comes with the answer. */
  NOT_YET: -0x1_0000,
  /** The same, and the disk Worker is what it waits for. */
  FROM_DISK: -0x1_0001,
  /** The same as `NOT_YET`, but nobody wakes the caller when the moment comes that `LOOK_AT` of its Worker's area has. It looks again then. */
  LOOK_AT: -0x1_0002,
  /** The same as `NOT_YET`, for a call that gives up after so long as `LIMIT` of the area says. */
  LIMITED: -0x1_0003,
  /** And this one ends with `EINTR` after every signal handler. */
  LIMITED_ONCE: -0x1_0004,
  /** A name or the contents of a file are missing, and the page may bring them, see `asks.rs` of the core. The call has changed nothing. */
  FROM_PAGE: -0x1_0005,
  /**
   * The call is about a file in a folder of the computer, so whoever has mounted that makes it. For a path, `LEFT` of the area says where
   * it goes on. The call has changed nothing.
   */
  OUTSIDE: -0x1_0006,
  /** The same as `FROM_DISK`, but the call has asked for that before, and the disk Worker has not answered yet. */
  STILL_ASKED: -0x1_0007,
  /** This Worker could not get the lock at once, or something of an earlier call has to be repaired first. */
  BUSY: -(2 ** 31) + 1,
  /** The disk Worker has to bring something first. `ask_disk` says for what to wait then. */
  NEEDS: -(2 ** 31) + 2,
  /** This call is not made in Rust, or not for this case. It goes when the last call is. */
  NOT_HERE: -(2 ** 31),
} as const

/** Who calls: the row of a thread, and above that the number of its Worker. */
export const Caller = { SLOT_BITS: 16, SLOT: 0xffff } as const

/** What a try or a step of a call says about itself. */
export const Step = {
  /** All bytes go in together, or none. */
  WHOLE: 1,
  /** The call has moved bytes already, so it does not wait for more. */
  LATER: 2,
  /** More steps may follow, so the open file has to stay the same. */
  MORE: 4,
  /** The call has waited and is made again. It goes on in the open file that it kept. */
  AGAIN: 8,
  /** Its time is over, so it does not wait any more. */
  LATE: 16,
  /** It takes a signal whose handler begins next, and then it never waits. */
  HANDLES: 32,
  /** The bytes stay where they are, for the next call that reads. */
  PEEK: 64,
  /** The call waits until it has everything, also when it has moved some already. */
  ALL: 128,
  /** The first piece that a program writes isn't eight bytes long, so it is no number for an `eventfd`, which takes each piece alone. */
  SPLIT: 256,
  /** Of a long read it hears where the bytes are, as `Shown` says, and copies them itself. They are read once `finish_read` says so. */
  IN_PLACE: 512,
  /** This call asked the disk for pages and will consume the reply in the thread's load row. */
  DISK: 1024,
  /**
   * Only for sockets, and only beside a single step: the module beside a program has bits of its own from here on, see `Tries`. The files
   * that come with the bytes close with `exec`.
   */
  CLOEXEC: 2048,
  /** As above. Whoever reads knows `END_MESSAGE`. */
  REPORT_FILES: 4096,
  /** As above. From this bit on it says how many files the step sends, or has room for. */
  FILES_SHIFT: 16,
} as const

/** The lists of the disk Worker on which a row belongs once its file is saved, see `NameCache`. A bit each. */
export const DiskList = {
  /** The file is gone, so it is on none any more. */
  NONE: 0,
  /** A directory whose names are in memory. */
  WHOLE: 1,
  /** A file with several names, which can be in directories that are not. */
  SHARED: 2,
  /** A file of which no name is. */
  LOOSE: 4,
} as const

/** What a listing shows of a name that the tree has, in place of its file, see `LISTED_NAME`. No file has one of these numbers. */
export const ListedAs = {
  /** It isn't shown: it was removed, and the tree doesn't know that yet. Or it is a device that isn't there now. */
  LEFT_OUT: 0,
  /** It is only on the disk, so the tree says what it leads to. */
  SAVED: -1,
} as const

/** What has become of a directory whose names were to leave memory, or of a file. */
export const Leaving = {
  /** Something of it is in use, or not saved. */
  Stays: 0,
  Gone: 1,
  /** There is nothing of it that could leave. */
  NotHere: 2,
} as const

/** What a read with `IN_PLACE` puts onto the stage when it has more bytes than that holds, in words. */
export const Shown = {
  /** Where they begin in the stream. It is the same as long as nobody has read them. */
  TAIL: 0,
  /** Their address, and how many of them are there. The others are at `REST`. */
  FIRST: 1,
  FIRST_BYTES: 2,
  REST: 3,
} as const
/** A bit beside the count of a step that has read some bytes, when the call still waits for more of them. */
export const NEEDS_MORE = 1 << 30
/** Another one, when files came with these bytes. The read ends here, also one that waits for more. */
export const END_MESSAGE = 1 << 29

/** What a call needs that only the page or the system image has. */
export const Wants = {
  /** A name in a directory. */
  NAME: 0,
  /** The contents of a file, to read them. Those of a program stay where they are. */
  TO_READ: 1,
  /** The same, and the store has to have them, because somebody changes them. */
  TO_CHANGE: 2,
} as const

/** How `open` takes a path. The lowest bits are those of its access, and from `FD_FLAGS_SHIFT` on are the flags of the descriptor. */
export const OpenHow = {
  ACCESS: 3,
  FOLLOW: 4,
  FD_FLAGS_SHIFT: 8,
} as const

/** What `open` answers beside a descriptor. */
export const OpenHas = {
  /** Instead of one: it is on a FIFO, and `finish_open` makes it. One more when that is to close with `exec`. */
  HALF: 1 << 29,
  /** `O_TRUNC` has taken only a part of a long file away, and `truncate` goes on with it. */
  TOO_LONG: 1 << 30,
} as const

/** To whom a job goes, when it is not a certain Worker, which has its number there. */
export const JobFor = {
  /** Whoever can take it first. */
  ANYBODY: -1,
  /** Somebody who has nothing to do. Without one it is not given away. */
  IDLE: -2,
} as const

/** What `claim_signal` answers: the number that the tables have for the signal, and whether another thread of the process sent it. */
export const Claimed = { SIGNAL: 63, FROM_THREAD: 64 } as const

/** Whether the page should open a deferred input source. */
export const InputDemand = { Gone: 0, Waiting: 1, Wanted: 2 } as const

/** How the child of a `posix_spawn` begins. Without a bit it is there as after `fork`. */
export const SpawnHow = { BEGINS_SESSION: 1, HAS_GROUP: 2, HAS_MASK: 4, SHARES_MEMORY: 8 } as const

/** What `take_over` answers besides a count: the Worker that is gone didn't have the lock, or somebody else has it by now. */
export const TakenOver = { NOT_THEIRS: -(2 ** 31) } as const

/** What `look_at_socket` puts onto the stage about a socket of the page, in words. */
export const SocketFacts = {
  /** The number of its row plus one, which the file of its name has. */
  NUMBER: 0,
  /** Which directions are over, as in `Shut`. */
  SHUT: 1,
  /** 1 when nobody can read any more what it sends. */
  IS_GONE: 2,
  /** The process at the other end, or the one that has sent the first datagram that waits. Then its user, its group and its gateway. */
  PID: 3,
  UID: 4,
  GID: 5,
  GATEWAY: 6,
  /** Which program the one at the other end ran when it connected, as `P.Executed` counts them. */
  IMAGE: 7,
  /** Its own port. For a connection to another computer it is the one there, and the host comes behind it. */
  PORT: 8,
  HOST_BYTES: 9,
  HOST: 10,
} as const

/**
 * For whom the page acts at the end of a path. It is root, and a program can put a link there that leads to what belongs to the
 * system. So it is root only where the path itself leads, see `rights.rs` of the core.
 */
export const ActsAs = {
  /** Root, wherever the path leads. */
  Itself: 0,
  /** The programs' user. */
  User: 1,
  /** Root, to change what has the last name. */
  Name: 2,
  /** Root, to change the file that has the name. */
  File: 3,
  /** The same, but only for what belongs to the system. */
  Owned: 4,
  /** Root, but only where the programs' user could change the names too. */
  ForUser: 5,
} as const
export type ActsAs = (typeof ActsAs)[keyof typeof ActsAs]

/**
 * How the page wants one path of a call to be followed. Without a bit it goes from the root, as the paths of programs do, and the
 * page is only root where that leads word for word.
 */
export const PathHow = {
  /**
   * The path does not leave the directory where it begins, which is the root of the path and of every link in it. The page is still
   * root behind a link that nobody but root can have put there.
   */
  IS_ROOTED: 1,
  /** It does not leave the volume of that directory either. */
  ONE_VOLUME: 2,
  /** Links that begin with a slash are refused. */
  LINKS_RELATIVE: 4,
  /** All links are. */
  LINKS_NONE: 8,
  /** A link that has the last name leads on. */
  FOLLOWED: 16,
  /** The page was the programs' user before the path began. */
  AS_USER: 32,
  /** The directory still has to be where the page has seen it. */
  KEEPS_NAME: 64,
  /** Nothing may have the last name. */
  IS_NEW: 128,
  /** The name is given to something else or goes away. One where another volume begins is busy. */
  TAKES_NAME: 256,
} as const

/**
 * What `F.Own` says of a file in a folder of the computer: its type, and above that the number by which locks know the file. It is the
 * same for everybody who has that file open. It is 0 until the computer has opened the file, and also when no descriptor leads to it, as
 * for the directory in which a process works. The host gives it, see `kernel/node/folder/table.ts`.
 */
export const FolderFile = { TYPE: 0xf, NUMBER_SHIFT: 4 } as const
/** Where the core names a file in a folder of the computer, and there is none. */
export const NO_TICKET = -1

/**
 * What the host answers instead of an errno when a call with a path is to be made once more, because the path has left the folder again.
 * One bit is added for each path that goes on there: the rest of it is in `LEFT` of the area. Without a bit the call begins anew, with the
 * paths of the program.
 */
export const GoesOn = { ANEW: -0x2_0000, FIRST_PATH: 1, SECOND_PATH: 2 } as const

/** What it hears when it isn't root there. Nothing has changed, and it can do the same as the programs' user. */
export const PageErrno = { NOTCAPABLE: 76 } as const
