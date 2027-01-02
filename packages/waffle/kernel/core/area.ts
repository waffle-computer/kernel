/** What each instance of the Rust module has to itself in the shared memory, in bytes. No program can reach it. */
import { MASK_WORDS } from "../tables/layout.ts"
import { SOURCE_WORDS } from "../tables/files.ts"
import { MAX_INOTIFY, MAX_SOCKETS } from "../tables/rows.ts"

const ALIGNED = 64
/** The longest path that Rust takes, and room after it for the vector steps of a search and for whole pieces of a link's text. */
const PATH_BYTES = 4096
export const LONGEST_PATH = PATH_BYTES - 1
const PATH_ROOM = PATH_BYTES + ALIGNED
/** Results that go back in more than one register, and the word whose store orders loads. */
const OUT = 0
/** How long the child has run that `wait` tells of. It comes behind the four words of its answer. */
const CHILD_TIME = OUT + 16
const FENCE = 56
/** The lower half of the last answer that JavaScript has got, see `RustCore.more`. */
const MORE = FENCE + 4
/** Bytes on their way between a program and the tables, in the place of the paths: no call has both. */
const STAGE_BYTES = 8192
/** A page datagram must fit on the stage in a single call. */
export const PAGE_DATAGRAM_BYTES = STAGE_BYTES
/** How many socket events the page takes from epoll at a time. */
export const MOST_NEWS = 64
/** The path of a call, and what a link on the way says. */
const PATHS = ALIGNED
const KEPT_AT = PATHS + 2 * PATH_ROOM
/** Paths a Worker remembers. With half as many it needs 41 KB less, and `stat` of 200 files in turn takes a tenth longer. */
const KEPT_BITS = 9
/** One remembered path, in words. The path itself has 64 bytes, and then comes what `stat` answers for `SEQ` of its inode. */
export const KEPT = {
  VERSION: 0,
  START: 1,
  LENGTH: 2,
  HOLDS: 3,
  INO: 4,
  UID: 5,
  GID: 6,
  SEQ: 7,
  PATH: 8,
  FOUND: 24,
  NAME: 38,
  WORDS: 40,
} as const
const KEPT_BYTES = KEPT.WORDS * 4
/**
 * What the calls of the disk Worker are given and answer. It follows no paths, so it remembers none, and this is in their place.
 */
const DISK_STAGE = KEPT_AT
const DISK_STAGE_BYTES = KEPT_BYTES << KEPT_BITS
/** Processes to wake once the lock is given back, a bit each, and a word for whoever else waits, see `beside` in `ground/src/lock.rs`. */
const WAKES = Math.ceil((KEPT_AT + (KEPT_BYTES << KEPT_BITS)) / ALIGNED) * ALIGNED
const WAKES_BESIDE = WAKES + MASK_WORDS * 4
/** Which watchers of the page, a bit for each `Inotify`. */
const WAKES_WATCHERS = WAKES_BESIDE + 4
/** Behind which word of `WAKES` there are none, and 0 only when none of all these is there. */
const WAKES_END = WAKES_WATCHERS + (MAX_INOTIFY / 32) * 4
/** Where the last step of a read left the position of its file, eight bytes. */
const POSITION = Math.ceil((WAKES_END + 4) / 8) * 8
/** How long the text on the stage is. */
const TEXT_END = POSITION + 8
/** How much text of links was read that no program has paid for yet. */
const LINKED = TEXT_END + 4
/** How many links the path of a call has led through. */
const LINKS = LINKED + 4
/** The texts that wait while a link behind which they go on is read, two words each. No path follows more than 40 links. */
const TRAIL = Math.ceil((LINKS + 4) / 8) * 8
const TRAIL_ROOM = 64
const TRAIL_BYTES = 8
/** The inodes whose readers wait for a change of this Worker, how many these are, and what the end of the change has to do. */
const OPENED = TRAIL + TRAIL_ROOM * TRAIL_BYTES
const OPENED_ROOM = 8
const OPENED_COUNT = OPENED + OPENED_ROOM * 4
const AT_END = OPENED_COUNT + 4
/** How many pages of the cache this Worker has taken since the disk Worker has saved everything, and which time that was. */
const TAKEN = AT_END + 4
const TAKEN_SINCE = TAKEN + 4
/** How many bytes behind its first step a long read has taken, which begin at `POSITION`. */
const REST = TAKEN_SINCE + 4
/**
 * For the pages that this Worker has taken for a long write: where the bytes of the program begin in the first one, how many
 * JavaScript has copied, and the page where it goes on. Only the kernel writes the first word, and nobody but JavaScript counts.
 */
const HELD_FROM = REST + 4
const COPIED = HELD_FROM + 4
const COPY_TO = COPIED + 4
/** What the disk has to bring before a call can be made: a row, a first page and how many, as in a row of `LOADS`. */
const NEED_OF = COPY_TO + 4
const NEED_FIRST = NEED_OF + 4
const NEED_COUNT = NEED_FIRST + 4
/**
 * How often a call of the page has asked for that, and the ticket of the save that it waits for. The page goes away to wait, and then
 * makes the call from its start again.
 */
const ASKED_BEFORE = NEED_COUNT + 4
const ASKED_SAVE = ASKED_BEFORE + 4
/**
 * What the page says beside a call, because a program can't say it: for whom it acts (`ActsAs`), and something about each of its
 * paths. Nobody looks at these in the area of a Worker.
 */
const ACTS_AS = ASKED_SAVE + 4
/** What it says about one path, in words. */
export const ASKED = {
  /** The row of the directory where a path without a slash begins. Somebody has it open. */
  FROM: 0,
  /** Bits of `PathHow`. */
  HOW: 1,
  /** Which file the last name has to be, or 0. */
  INO: 2,
  VOLUME: 3,
  /** The number of the directory that it has to be in, or 0. Then the name has to be `NAME`, too. */
  PARENT: 4,
  /** What `Head.MOVED` was when the page saw where the directory `FROM` is. */
  MOVED: 5,
  /**
   * How long that file was then, eight bytes, and when its contents had changed last. The page has read these when that isn't 0. And
   * when anything about the file had changed last, or 0.
   */
  LENGTH: 6,
  SINCE: 8,
  CHANGED: 10,
  /** The core answers here: the directory that a path with `IS_ROOTED` has led to. */
  LED: 12,
  /** How long that name is. It is empty for a directory that has no name there, as with dots. */
  NAME_BYTES: 14,
  /** With room for the longest one. */
  NAME: 16,
  WORDS: 80,
} as const
const ASKED_BYTES = ASKED.WORDS * 4
/** What a start learns about the file of a program, from the start of the stage on, in words. */
export const PROGRAM = {
  /** When its contents changed last, and how many bytes they have, eight bytes each. */
  CONTENTS: 0,
  LENGTH: 2,
  VOLUME: 4,
  INO: 5,
  /** Its row, and the handle when the call has opened it. */
  ROW: 6,
  HANDLE: 7,
  /** Whether its contents are in the system image or with the page, and what stands for them then. */
  IS_ELSEWHERE: 8,
  SOURCE: 10,
  WORDS: 18,
} as const
/** What `take_changed` has put onto the disk Worker's stage, from `OUT` on, in words. */
export const TAKEN_PART = {
  /** So many words of records, from the start of the stage. */
  RECORDS: 0,
  /** So many rows for the lists of the disk Worker, from the end of the stage down. */
  LISTED: 1,
  /** The first page that has to be written, or 0. `frozen_pages` tells all of them. */
  FROZEN: 2,
  WORDS: 4,
} as const
/** What `let_pages_go` says, from `OUT` on, in words. */
export const PAGES_GONE = {
  /** The page at which it looked last. */
  HAND: 0,
  /** So many pages of saved files have left. */
  GONE: 1,
  /** So many of files in memory could leave. They are on the stage. */
  ASIDE: 2,
  /** So many could leave, but stay for somebody who has asked for them and had no turn since. */
  KEPT: 3,
  WORDS: 4,
} as const
/** What `expect_pages` says, from `OUT` on, in words. */
export const PAGES_EXPECTED = {
  /** The number of the file. */
  FILE_NUMBER: 0,
  /** Where the first page is on disk. The others follow it there. */
  BLOCK: 1,
  /** Which page of the file's map has to be there first, as `MapPage`, or 0. */
  MAP: 2,
  WORDS: 4,
} as const
/** How many rows are free, from `OUT` on, in words: what `count_free_rows` has counted, or what `let_names_go` has made free. */
export const FREE_ROWS = {
  INODES: 0,
  /** For names and texts. */
  ENTRIES: 1,
  WORDS: 2,
} as const
/**
 * An entry of a directory as `fd_readdir` of Preview 1 gives it, in bytes: where to go on behind it, the number of the file, how long the
 * name is, the type and the name. The next one follows without a gap.
 */
export const DIRENT = { GO_ON: 0, FILE: 8, NAME_BYTES: 16, TYPE: 20, NAME: 24 } as const
/**
 * A name that the tree has, in words. The disk Worker says on its stage which one it is, and `which_are_listed` puts in the same place what
 * a listing shows of it: a file and its `FileType`, or in place of the file one of `ListedAs`.
 */
export const LISTED_NAME = { HASH: 0, COOKIE: 1, FILE: 0, TYPE: 1, WORDS: 2 } as const
/** How far `names_behind` has looked, from `OUT` on, in words. */
export const NAMES_LOOKED = {
  /** The row of the name at which it looked last, and its cookie. */
  ENTRY: 0,
  COOKIE: 1,
  /** 1 when none comes behind that. */
  IS_OVER: 2,
  WORDS: 3,
} as const
/**
 * What `put_names` finds on the disk Worker's stage for each name, in words. The name follows, in whole words. For a file that has no
 * row yet, then come its inode as in `Saved`, the words of its row for the first pages, and its text.
 */
export const GIVEN_NAME = {
  /** Its file, if that is in memory by another name, or 0. */
  ROW: 0,
  FILE: 1,
  COOKIE: 2,
  /** How long the name is, in bytes. */
  LENGTH: 3,
  /** How long the text is, in bytes. Whole words. */
  TEXT: 4,
  WORDS: 5,
} as const
/** One for each path that a call can have. An open file has the first one. */
const ASKED_ROOM = 2
const ASKED_AT = Math.ceil((ACTS_AS + 4) / 8) * 8
/** What the core says beside its answer: whether the last `open` of this Worker has made the file. */
const HAS_MADE = ASKED_AT + ASKED_ROOM * ASKED_BYTES
/** The process that was woken first when this Worker last woke several at once. */
const FIRST_WOKEN = HAS_MADE + 4
/** With an answer of the same name, eight bytes each: when a call that waits looks again, and how long it may wait. */
const LOOK_AT = Math.ceil((FIRST_WOKEN + 4) / 8) * 8
const LIMIT = LOOK_AT + 8
/** Which `epoll`s one change has asked for news so far, and which of them had some, a bit for each. */
const EPOLLS_ASKED = LIMIT + 8
const EPOLLS_WITH_NEWS = EPOLLS_ASKED + 8
/** The thread whose question to the page counts for the call that is being made, and the name that a call has missed, see `asks.rs`. */
const ASKER = EPOLLS_WITH_NEWS + 8
const WANTED = ASKER + 4
/**
 * What a call needs from the page, a word each. For a name: its directory, the number of that file, the hash of the name, and where its
 * bytes are and how many. For the contents of a file: its row, its number, and all that stands for them, whose first word is the hash.
 */
export const WANTED_NAME = {
  DIRECTORY: 0,
  FILE: 1,
  HASH: 2,
  TEXT: 3,
  LENGTH: 4,
  /** One of `Wants`. */
  WHAT: 5,
  /** The program of the system image that has these contents, counted from 1, or 0. */
  PROGRAM: 6,
  SOURCE: 7,
  WORDS: 7 + SOURCE_WORDS,
} as const
/**
 * The open file of a folder of the computer that this Worker closed last and has not told the host yet, or 0. The row of each such file
 * says which one comes after it.
 */
const CLOSED = WANTED + WANTED_NAME.WORDS * 4
/** The errno when the computer has lost something of a file that this Worker has told of, for the program's `close`, or 0. */
const CLOSE_ERRNO = CLOSED + 4
/**
 * Where a path has come into a folder of the computer, a word each. The answer `OUTSIDE` comes with one for each path of the call. When a
 * path leaves the folder again, the host writes here how it goes on, and the call is made once more.
 */
export const LEFT = {
  /** The row of the directory that stands for the folder, or 0 when this path stays in the tables. */
  DIRECTORY: 0,
  /** The ticket of the open file in the folder where the path begins there, or `NO_TICKET` when it came in at the folder itself. */
  FROM: 1,
  /**
   * How many bytes are left of the path. They are in the second place for paths, but for the first of two they are beside the stage. The
   * host puts them where the bridge puts a path of the program.
   */
  UNREAD: 2,
  /** Of the second path when it leads nowhere. It counts only when the first one is right, and the host finds that out. */
  ERRNO: 3,
  /** 1 when no path goes on there, and the call wants to know what the file at `FROM` is called, for a link of `/proc`. */
  WANTS_NAME: 4,
  /** How many links the path has gone through, wherever they were. To leave the folder counts as one more. */
  PASSED: 5,
  WORDS: 6,
} as const
/** One for each path that a call can have. */
const LEFT_AT = CLOSE_ERRNO + 4
const LEFT_ROOM = 2
/** What the host asks about a call in a folder of the computer, or about a file that is open there, a word each. */
export const OUTSIDE_FACTS = {
  /** Who makes the call, and what the process takes from the modes of new files. */
  UID: 0,
  GID: 1,
  UMASK: 2,
  /** The number of the folder's file system for programs. */
  DEVICE: 3,
  /** Of an open file: the word `F.Flags` of its row, and its type as Preview 1 counts them. */
  FILE_FLAGS: 4,
  FILE_TYPE: 5,
  /** The row of the file that a program has got last. */
  FILE_ROW: 6,
  WORDS: 7,
} as const
const OUTSIDE_AT = LEFT_AT + LEFT_ROOM * LEFT.WORDS * 4
/** The second text of a call that has two, while the first path is followed. */
const ASIDE = Math.ceil((OUTSIDE_AT + OUTSIDE_FACTS.WORDS * 4) / ALIGNED) * ALIGNED
/** Hints: under which name a directory was found the last time. */
const NAMED = ASIDE + PATH_ROOM
const NAMES_KEPT = 256
/**
 * Sockets that a search for lost ones has seen, and those whose queues it still has to look at, a bit each. It can come at the end of a
 * call whose result is still on the stage and in the place of both paths.
 */
const SOCKET_MASK_WORDS = MAX_SOCKETS / 32
const REACHED = NAMED + NAMES_KEPT * 4
const PENDING = REACHED + SOCKET_MASK_WORDS * 4
const BYTES = Math.ceil((PENDING + SOCKET_MASK_WORDS * 4) / ALIGNED) * ALIGNED

export const AREA = {
  STAGE: PATHS,
  STAGE_BYTES,
  DISK_STAGE,
  DISK_STAGE_BYTES,
  WAKES,
  WAKES_BESIDE,
  WAKES_WATCHERS,
  WAKES_END,
  POSITION,
  TEXT_END,
  LINKED,
  LINKS,
  TRAIL,
  TRAIL_ROOM,
  TRAIL_BYTES,
  OPENED,
  OPENED_ROOM,
  OPENED_COUNT,
  AT_END,
  TAKEN,
  TAKEN_SINCE,
  REST,
  HELD_FROM,
  COPIED,
  COPY_TO,
  NEED_OF,
  NEED_FIRST,
  NEED_COUNT,
  ASKED_BEFORE,
  ASKED_SAVE,
  ACTS_AS,
  ASKED: ASKED_AT,
  ASKED_BYTES,
  ASKED_ROOM,
  HAS_MADE,
  FIRST_WOKEN,
  LOOK_AT,
  LIMIT,
  EPOLLS_ASKED,
  EPOLLS_WITH_NEWS,
  ASKER,
  WANTED,
  CLOSED,
  CLOSE_ERRNO,
  LEFT: LEFT_AT,
  LEFT_BYTES: LEFT.WORDS * 4,
  LEFT_ROOM,
  OUTSIDE: OUTSIDE_AT,
  ASIDE,
  NAMED,
  NAMES_KEPT,
  SOCKET_MASK_WORDS,
  REACHED,
  PENDING,
  PATH_BYTES,
  LONGEST_PATH,
  PATH_ROOM,
  OUT,
  CHILD_TIME,
  FENCE,
  MORE,
  PATHS,
  KEPT: KEPT_AT,
  KEPT_BITS,
  KEPT_BYTES,
  BYTES,
} as const

/** What the page has in the place of a program's memory, for the paths and bytes of one call, see `page.ts`. */
const ROOM_ANSWER = 1024
export const ROOM = {
  /** What the kernel answers, and lists of pieces. */
  ANSWER: 0,
  PATH: ROOM_ANSWER,
  /** For a call with two paths. */
  OTHER_PATH: ROOM_ANSWER + PATH_ROOM,
  DATA: ROOM_ANSWER + 2 * PATH_ROOM,
  BYTES: ROOM_ANSWER + 2 * PATH_ROOM + STAGE_BYTES,
} as const
