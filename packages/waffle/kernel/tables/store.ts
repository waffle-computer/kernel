/**
 * All file state in one stretch of fixed shared memory, addressed as 32-bit words from its start:
 * header | undo log | hash buckets | inodes | dentries | handles | backing losses | rows that stay | page table | 4 KiB pages.
 * Index 0 of every table is unused, so 0 means "none" in every link.
 *
 * Enums, because Bun puts their numbers into the code. The fields of an object would be loads at run time.
 */
export const PAGE = 4096
export const PAGE_WORDS = PAGE / 4

export enum Head {
  /** Who has the lock, see `ownerWord`, and `LOCK_WAITERS`. In the joined kernel it guards the kernel's tables too. */
  LOCK = 1,
  /** Who is changing something under the lock, or 0. Only builds that check the lock's use say it here. */
  AT_WORK = 2,
  /** Odd while names change. */
  NAMES = 3,
  /**
   * Entries in the undo log. Above zero with the lock's owner gone, a change was cut short and is undone.
   * Below zero, it was finished and readers may have seen it: only its sequence words are still to be closed.
   * See `undo.ts`.
   */
  UNDO = 4,
  INODE_FREE = 5,
  INODE_HIGH = 6,
  DENTRY_FREE = 7,
  DENTRY_HIGH = 8,
  PAGE_FREE = 9,
  PAGE_HIGH = 10,
  PAGES_LEFT = 11,
  HANDLE_FREE = 12,
  HANDLE_HIGH = 13,
  DIRTY_INODES = 14,
  DIRTY_DENTRIES = 15,
  DIRTY_PAGES = 16,
  DIRTY_PAGE_COUNT = 17,
  /** First of the files that nothing names or holds any more. Their pages are freed in steps. */
  DYING = 18,
  /** A `Durable`. */
  DURABLE = 19,
  /**
   * `DISK_IDLE` is a `DiskState`. `SYNC_ERRNO` is how the last commit went that a sync waited for, or 0 after any that went well.
   * Unless `FAILED` is set, it is tried again.
   */
  DISK_IDLE = 20,
  DISK_WAKE = 21,
  SYNC_WANT = 22,
  SYNC_DONE = 23,
  SYNC_ERRNO = 24,
  /** 1 from the first change that is written until the flush after it has returned. It stays when the disk refused something. */
  COMMITTING = 28,
  COMMITS = 29,
  /** Finished changes that the disk has to hear of, so that the disk Worker can tell when programs have gone quiet. */
  CHANGES = 30,
  /** Sums over all commits, for the report: microseconds the disk Worker wrote and flushed, and bytes. */
  WRITE_US = 32,
  FLUSH_US = 33,
  LOG_BYTES = 34,
  PAGES_OUT = 35,
  PAGES_IN = 36,
  /** Checkpoints, and microseconds of work and bytes of all of them together. They run in steps between commits. */
  CHECKPOINTS = 37,
  CHECKPOINT_US = 38,
  CHECKPOINT_BYTES = 39,
  /** Errno for calls that would add something, or 0. There may be room for what is unsaved, but not for more. */
  FULL = 40,
  /** `CHANGES` when that was found: without a change since, asking again at once is of no use. */
  FULL_AT = 41,
  /** 1 once the disk Worker is known to be gone. */
  DISK_GONE = 42,
  /** Not 0 once a flush has failed, or the disk Worker is gone: nothing will be saved any more. See `Failed` in `store/disk/`. */
  FAILED = 44,
  /** The longest flush, in microseconds. */
  FLUSH_MAX_US = 45,
  /** Pages on the dirty list that no file has any more. New contents take these first. */
  PAGE_AGAIN = 46,
  /** Where page 0 begins, as `Layout.page`. It is the only offset that depends on how many pages there are. */
  PAGE_AT = 47,
  /** How many pages there are. */
  PAGES = 25,
  /** The number that the next new file gets. None is ever given twice in a volume, whichever row the file has. */
  NEXT_FILE = 26,
  /**
   * The first page that the disk Worker has taken for the table of a directory, see `InodeField.AWAY`, while it fills them. The others
   * follow by `PageField.AGAIN`. They are not among those of `HELD`, so that it can let other pages go meanwhile.
   */
  AWAY_FIRST = 27,
  /** The first page with what the disk Worker has answered to those who list a directory with a table. The others follow in the same way. */
  ANSWERS_FIRST = 31,
  /**
   * The first of `ANSWER_PAGES` that are kept for such an answer as long as any directory has a table, or 0. So a directory can also be
   * listed when no page is free.
   */
  ANSWERS_KEPT = 43,
  /**
   * Odd while a name goes away or moves, or who may search a directory changes. As long as it stays the same, a path
   * that led somewhere still leads there for the same user. New names leave it alone. In a cache line of its own.
   */
  MOVED = 48,
  /** The time of the latest change that the volume has on the disk, two words: as it was opened, and then after each commit. See `LATEST`. */
  LATEST_SAVED = 60,
  /** Of which kinds of change somebody wants to hear, as bits of `Change`, or 0. Whoever looks up a path has this line in its cache. */
  WATCHED = 62,
  /**
   * One word per Worker number: twice how often the number was given to another Worker, and `IS_RETIRED` once the Worker that
   * has it now may change nothing more.
   */
  RETIRED = 64,
  /** What a `DiskHold` asks for, and the `FileState` that came of it. */
  DISK_HOLD = 320,
  FILE_STATE = 321,
  /** Counts how often the disk Worker was told to make sure that its file is still the site's. */
  FILE_DOUBTS = 322,
  /** Loads of whole directories or single names from disk. */
  NAMES_IN = 323,
  /** Evictions of whole directories, batches of names or directory tables. */
  NAMES_OUT = 324,
  /** 1 from when the browser is about to stop the page and its Workers until it lets them go on. Nothing is written to the volume then. */
  PAGE_STOPPED = 325,
  /** The time of the last change, two words. The next one is later, even when the clock was put back. Under the lock. */
  LATEST = 326,
  /** The number of the last question that a process asked the page, see `AskField`. */
  QUESTIONS = 328,
  /** As `NEXT_FILE`, for the files of all volumes in memory. */
  NEXT_MEMORY_FILE = 329,
  /** Places of pages in the disk Worker's own memory that no file names any more, about. It looks for them now and then. */
  PLACES_LOST = 330,
  /** A `LossState`, and the time of the latest change that is left, two words. */
  LOSS = 331,
  LOSS_SINCE = 332,
  /** 1 once this mount has flushed a mark of its own. Until then a sync asks the disk Worker, also when nothing has changed. */
  MARKED = 334,
  /**
   * 1 while a question has no answer because pages stay in memory for others who have asked for them. Whoever has had its turn wakes the
   * disk Worker then.
   */
  ROOM_AWAITED = 335,
  /** In blocks of 4 KiB, as of the last commit: what the volume's file can hold, what of that is free, and what programs can fill. */
  DISK_BLOCKS = 336,
  DISK_FREE = 337,
  DISK_AVAILABLE = 338,
  /** So many of `FILE_DOUBTS` the disk Worker has looked into. */
  DOUBTS_SETTLED = 339,
  /**
   * Inodes, and slots of the names' table, that all volumes in memory have together. Theirs cannot leave the tables, so beside a
   * saved volume there is a limit on both, see `shares.rs`.
   */
  MEMORY_INODES = 341,
  MEMORY_SLOTS = 342,
  /**
   * For the message when the lock was misused, and only in builds that check it: when `AT_WORK` was said, when a Worker was last
   * told to stop, and who last lost the lock to somebody else, to whom and when. Times are milliseconds and wrap.
   */
  WORK_AT = 343,
  STOP_AT = 344,
  LOST_BY = 345,
  LOST_TO = 346,
  LOST_AT = 347,
  /** 1 while nobody can see the page. Then the disk Worker leaves undone what no program needs. */
  PAGE_HIDDEN = 348,
  /** 1 once somebody has looked at the page of this volume. */
  SEEN = 349,
  /**
   * The first and the last of the names that the disk Worker is bringing into memory. No path leads to them yet. Then
   * their directory, from when they are on its list until a lookup finds all of them. Should the disk Worker be lost, others end this.
   */
  COMING_FIRST = 350,
  COMING_LAST = 351,
  COMING_IN = 340,
  /** A row per volume beside the first one, see `MountField`. A volume's number is that of its row. The first row counts the pages of all others. */
  MOUNTS = 352,
  /**
   * A word per Worker and one for the page itself: the first of the pages that it has taken for a long write and that no file has
   * yet, or 0. The others follow by `PageField.AGAIN`.
   */
  HELD = 480,
  /** Last, because `Sizes.loads` says how many there are: one request for pages or names that are only on disk for each who can wait for them. */
  LOADS = 608,
}

export enum LoadField {
  STATE = 0,
  INODE = 1,
  FIRST = 2,
  COUNT = 3,
  ERRNO = 4,
  WORDS = 8,
}
export enum LoadState {
  NONE = 0,
  ASKED = 1,
  DONE = 2,
}
/** The rest of a row of `LOADS`: what a process wants from the page, a file's contents or a name. */
export enum AskField {
  /**
   * The number of the question while there is no answer. Then the errno below 0, until the process has seen it, or
   * `-EAGAIN` when it has to look again. 0 when it wants nothing.
   */
  STATE = 5,
  /** The number of the file whose contents are missing, or of the directory in which the name is. */
  WHAT = 6,
  /** The hash of the name, or 0. */
  NAME = 7,
}

export const MAX_VOLUMES = 16
/**
 * The part of all pages in the cache that volumes in memory may have together. The disk Worker keeps the rest of theirs. Beside a
 * saved volume it is also their part of all inodes and names. Nothing else can make room for those.
 */
export const MEMORY_SHARE = 0.5
/** So many pages all files in memory may have together when nobody says how many: 512 MiB. */
export const MEMORY_PAGES = 131_072
/**
 * So many pages the system's own files may have beside those. These are the time zones, which take one each: 598 when a program
 * reads them all. Only one that somebody has read takes its page.
 */
export const SYSTEM_PAGES = 640
/** The volume that a disk can save. Every inode is in it that says nothing else. */
export const FIRST_VOLUME = 0
export enum MountField {
  /** A `MountState`. */
  STATE = 0,
  /** The mounted directory, and the one that it hides. */
  ROOT = 1,
  COVERED = 2,
  /** The name that leads to `ROOT` instead of `COVERED`. */
  NAME = 3,
  /** Pages in use, and how many there may be. */
  PAGES = 4,
  LIMIT = 5,
  /** Only in the first row: how many of the pages are maps. They cannot leave the cache. */
  MAPS = 6,
  /** 1 when its pages count only here: it has the system's own files, see `SYSTEM_PAGES`. */
  OWN_ROOM = 7,
  WORDS = 8,
}
export enum MountState {
  FREE = 0,
  MOUNTED = 1,
  /** No name leads there any more, and what was in it is being freed. */
  ENDING = 2,
}
/** In place of the first page: what is needed are the names of this directory. */
export const LOAD_NAMES = -1
/** In place of the first page: what is needed are that many free pages, as `COUNT`, for a file in memory. */
export const LOAD_ROOM = -2
/** In place of the first page: what is needed is what comes behind this cookie, as `COUNT`, when this directory with a table is listed. */
export const LOAD_LIST = -3
/** The directory gets a table even if it could come whole. */
export const LOAD_TABLE = -4
/** Only names with this hash, in COUNT. */
export const LOAD_HASH = -5
/** Room in memory is made this many times for one call, because others may take it first. After that it counts as full. */
export const ROOM_TRIES = 64
/** So many lost places are worth a look through all of them, when they are also this part of those in use. */
export const PLACES_LOST_LEAST = 256
export const PLACES_LOST_SHARE = 1 / 8

/** Whether the volume has lost commits that were saved. */
export enum LossState {
  NONE = 0,
  /** The commits after them are kept until somebody says `SEEN`. */
  FOUND = 1,
  /** A person knows. The disk Worker gives up what it kept, and says `NONE`. */
  SEEN = 2,
}
/** What a disk Worker is asked to do with the volume's file. */
export enum DiskHold {
  KEEP = 0,
  LET_GO = 1,
  /** The disk Worker has begun its last save since. */
  HEARD = 2,
  /** The page ends. The file closes once everything is saved, and a disk that refuses is asked again until then. */
  ONCE_SAVED = 3,
}
export enum FileState {
  OPEN = 0,
  /** Closed for another tab. Programs live on, and whoever needs the disk waits. */
  CLOSED = 1,
  /** Somebody else has written to the volume, or it is not there any more. Nothing more will be saved. */
  CHANGED = 2,
  /** The site's data was cleared. The page has to be loaded again. */
  CLEARED = 3,
  /** The device fails. Nothing more will be saved, or read. */
  BROKEN = 4,
  /** Whatever could be saved is. The file and the lock are about to be free, in WebKit as soon as the page's own thread has time. */
  CLOSING = 5,
  /** Somebody wants the file back. The disk Worker is in line for the lock, or has it and opens the file. */
  RETURNING = 6,
  /** Closed too, and nobody wants the file back. The disk Worker is leaving the line for the lock, and may still get it. */
  LEAVING = 7,
}

/** What becomes of changes in the first volume. */
export enum Durable {
  /** They are only in the shared memory, and no disk Worker looks at them. */
  NO = 0,
  /** The disk Worker saves them. */
  DISK = 1,
  /** It has them in its own memory, so that they can leave the shared one. Nothing is saved, and no sync waits. */
  WORKER = 2,
}

export enum DiskState {
  /** At work, or already told that there is some. */
  AWAKE = 0,
  /** Nothing to do. The next change wakes it. */
  IDLE = 1,
  /** Changes wait for a quiet moment. Only a sync or too many changed pages wake it earlier. */
  GATHERING = 2,
}

export enum InodeField {
  /** Type in the high half, `PERMISSIONS` in the low one. The four bits between are the kernel's. 0 is a free inode. */
  MODE = 0,
  UID = 1,
  GID = 2,
  NLINK = 3,
  SIZE = 4,
  /** Two words each, as in `time.ts`. No two changes of a volume have the same `CTIME`. */
  ATIME = 6,
  MTIME = 8,
  CTIME = 10,
  /** Odd while this inode's fields or contents change. */
  SEQ = 12,
  OPENS = 13,
  /** Of a directory: its first and its last name, the directory it is in, and how many names it has. */
  FIRST = 14,
  LAST = 15,
  PARENT = 17,
  COUNT = 18,
  /** Of anything but a directory: when its contents changed last, two words. Programs can set `MTIME`, but not this. */
  CONTENTS = FIRST,
  /** The number of the volume that it is in. A new file has its directory's. It is never saved. */
  VOLUME = 16,
  /**
   * Of a device: its number. Of a file: 0, or the slot with the hash of its contents, which are not in the volume. As long
   * as it has that, pages that it has already do not count.
   */
  AUX = PARENT,
  /** Of anything but a directory: how many of its names are in memory. */
  NAMED = COUNT,
  /** Next dirty inode, `END`, or 0 when clean. */
  DIRTY = 19,
  /** Shared holders, or -1 for one exclusive holder. */
  FLOCK = 20,
  /** Of a file or directory that nothing names or holds any more: the next one. Nobody can have locked it. */
  NEXT_DYING = FLOCK,
  /**
   * Its number on disk, which is also the one that programs see, and `ON_DISK`. Which row a file has can change while
   * nobody uses it, and a row has other files later. The number stays, and no other file ever gets it.
   */
  FILE = 21,
  /** Pages, and map pages. A symbolic link has its first slot in `DIRECT` instead, and nothing else. */
  DIRECT = 22,
  INDIRECT = 29,
  DOUBLE = 30,
  /** Of a directory: which of its names are only on the disk, as `Absent`. */
  ABSENT = DIRECT,
  /** Of a directory that was removed: the number of the one it was in. Its row keeps that until another file has it. */
  ABOVE = 23,
  /** Of a directory: the cookie of its next name. */
  COOKIE = 24,
  /**
   * Of a directory with `Absent.SOME`: the page with the numbers of those that its table is in, see `AWAY_PAGES`. Then how many
   * names are in the table, and how many of its places are in use, with those that were given up.
   */
  AWAY = 25,
  AWAY_COUNT = 26,
  AWAY_USED = 27,
  /** Fewest pages the file had since the last commit: older pages past it must not come back. */
  CUT = 31,
  WORDS = 32,
}
/** Which names of a directory are only on the disk. */
export enum Absent {
  /** All are in memory, so a name that is not there does not exist. */
  NONE = 0,
  /** All, and it has some. Nobody can say that a name does not exist. */
  ALL = 1,
  /** Those in its table, and no others. */
  SOME = 2,
}
/**
 * The table of a directory says of each name that is only on the disk its hash and its cookie. It is in pages of the cache. One more
 * page has how many these are, a power of two, and then their numbers.
 */
export const AWAY_PAGES = 0
export const AWAY_FIRST_PAGE = 1
export const AWAY_MOST_PAGES = 512
/** A place in the table: two words, and so many in a page. */
export const AWAY_HASH = 0
export const AWAY_COOKIE = 1
export const AWAY_WORDS = 2
export const AWAY_PLACES = PAGE_WORDS / AWAY_WORDS
/** In place of a cookie: nothing was ever here, so a search ends, or the name has come into memory, and the search goes on. */
export const AWAY_EMPTY = 0
export const AWAY_GIVEN_UP = -1
/** At most so many of so many places are in use. */
export const AWAY_FULL = 3
export const AWAY_FULL_OF = 4
/**
 * A page with a part of an answer begins with the row of `LOADS` whose question it answers, or 0 while it is kept for the next one. Then
 * come how many bytes of entries are in it, and in the first one that is kept how many directories have a table. The entries are as
 * `fd_readdir` gives them, and none goes over the end of a page.
 */
export const ANSWER_LOAD = 0
export const ANSWER_BYTES = 1
export const ANSWER_TABLES = 2
export const ANSWER_ENTRIES = 4
/** So many pages have room for the longest answer: all that one step of a listing takes, and the entry that goes over the end of that. */
export const ANSWER_PAGES = 3
/** In `InodeField.FILE`: the disk has a record of it. */
export const ON_DISK = 1 << 31
export const LAST_FILE = 0x7ffffffe
/** A directory gives each of its names a cookie, and none twice. */
export const LAST_COOKIE = 0x7ffffffe
/** The first two places in a directory are `.` and `..`. */
export const FIRST_COOKIE = 3
/** In `Stat.aux` and on disk: the contents of this file are not in the volume, and there is a hash of them. */
export const HAS_SOURCE = 1
/** The number of the file that has this row. */
export const fileAt = (w: Int32Array, at: Layout, row: number): number =>
  w[at.inode + row * InodeField.WORDS + InodeField.FILE]! & ~ON_DISK
export const DIRECT_PAGES = 7
/** The part of `InodeField.MODE` that `chmod` sets. The bits between it and the type are the kernel's own. */
export const PERMISSIONS = 0xfff
export enum ModeFlag {
  /** On a directory: a name that is not here may still come. */
  NAMES_COME = 0x8000,
  /** On a regular file: look in memoryObjects first. Never saved. */
  MEMORY_OBJECT = NAMES_COME,
  /** On a directory: what is not here may be computed. Only the root of such a volume is an inode. */
  NAMES_COMPUTED = 0x4000,
  /**
   * On a regular file: it may have pages behind its end, and a cut looks for them. Without it, it has none but those of its contents
   * before a renewal that isn't over. Never saved.
   */
  RESERVED = NAMES_COMPUTED,
  /** On a file: the page made it for a program of its own, and nobody has written to it since. So the page may change it, whether its contents are here or not. */
  OF_IMAGE = 0x2000,
  /** On a directory: the tables know nothing of what is in it, and a path that gets there goes on elsewhere, see `Outside`. Only the root of such a volume is an inode. */
  OUTSIDE = 0x1000,
}
/** From this number on a file is computed and has no inode. */
export const COMPUTED = 2 ** 30
/** In place of a map page's number: it is not in memory, and the disk Worker can make it again. */
export const COLD_MAP = -1
/** What a page has as its index that has nothing of the contents: which one of its file or directory it is. */
export enum MapPage {
  /** The one that `INDIRECT` names. */
  FIRST = -1,
  /** The one that `DOUBLE` names. It holds the numbers of others. */
  MAPS = -2,
  /** The first of those others. The next one is one less. */
  OTHERS = -3,
  /** Of a directory: the one that `AWAY` names, and then those of the table, each one less. All others are above it. */
  AWAY = -2048,
}

export enum DentryField {
  PARENT = 0,
  CHILD = 1,
  HASH = 2,
  /** Name length, and `DentryFlag` above it. */
  LENGTH = 3,
  BUCKET_NEXT = 4,
  NEXT = 5,
  PREVIOUS = 6,
  COOKIE = 7,
  DIRTY = 8,
  /** 28 bytes of name, or the first overflow slot for a longer one. */
  NAME = 9,
  WORDS = 16,
}
export const LONGEST_NAME = 255
/** As on Linux, where the zero at the end counts too. */
export const LONGEST_PATH = 4095
/** The part of `DentryField.LENGTH` that is the length. */
export const NAME_LENGTH = 0xffff
export enum DentryFlag {
  SAVED = 0x10000,
  GONE = 0x20000,
}
export const INLINE_NAME_WORDS = DentryField.WORDS - DentryField.NAME
/**
 * A slot that holds more of a long name, or of what a symbolic link says: no parent, its next slot, then 56 bytes. The
 * parent word stays 0 so that a stale directory position can never take one for a live entry.
 */
export enum OverflowField {
  NEXT = 1,
  NAME = 2,
}
export const OVERFLOW_WORDS = DentryField.WORDS - OverflowField.NAME

/** In `HandleField.DIR_AT`: the name by which the file was opened is gone. */
export const NAME_REMOVED = 1 << 30
export enum HandleField {
  INODE = 0,
  FLAGS = 1,
  OWNER = 2,
  FLOCK = 3,
  /**
   * Of a directory: the name that its listing was at last, as a hint. Of any other file: the name that it was opened by, which a
   * move passes on. With `NAME_REMOVED` once that is gone, and then the rest is a hint for those who watch. 0 when nobody has said.
   */
  DIR_AT = 4,
  NEXT = 5,
  /** Where the next read or write is, a double. Only the joined kernel uses it. */
  POSITION = 6,
  WORDS = 8,
}

export enum PageField {
  /** Next free or next dirty page. */
  NEXT = 0,
  STATE = 1,
  INODE = 2,
  INDEX = 3,
  /**
   * The block of the volume's file that has these bytes, or 0. Such a page can leave memory: its block, negated,
   * then stands in the file's page map. A page of a volume in memory has 0 here, and can go to the disk Worker's own memory.
   */
  PLACE = 4,
  /** Above 0 when it was used again after it came: then it stays once when others leave memory. Only a hint, set without the lock. */
  USED = 5,
  /** Next page of the list `PAGE_AGAIN`, or of one of those that Workers have taken, such as `Head.HELD` and `Head.AWAY_FIRST`. */
  AGAIN = 6,
  WORDS = 8,
}
export enum PageState {
  /** On the dirty list. */
  DIRTY = 1,
  /** The disk Worker is reading it for a commit: a change takes a new page. */
  FROZEN = 2,
  /** No longer in use, but still on the dirty list or frozen. */
  DROPPED = 4,
  /** A Worker has it for a long write and copies bytes into it without the lock. No file has it yet, but it may still be on the dirty list. */
  HELD = 8,
}

/** The lock word: who has it, and this bit when somebody may be asleep on it. */
export const LOCK_WAITERS = 1 << 30
export const LOCK_OWNER = LOCK_WAITERS - 1
/** Who has it is a Worker's number, and how often that number was given to another Worker. */
export const TURN_SHIFT = 8
export const LOCK_NUMBER = (1 << TURN_SHIFT) - 1
export const MAX_WORKERS = Head.DISK_HOLD - Head.RETIRED
/** In a word of `Head.RETIRED`. */
export const IS_RETIRED = 1
/**
 * What the lock says when Worker `number` has it, whose word in `Head.RETIRED` is `life`. No two Workers have the same, also
 * when one gets the other's number. Whoever has looked at the lock and swaps itself in later relies on that: the swap must
 * fail when the lock belongs to somebody else by then. After four million Workers under one number the count begins again.
 */
export const ownerWord = (number: number, life: number): number =>
  (((life >>> 1) << TURN_SHIFT) | number) & LOCK_OWNER
export const END = -1
export const NO_CUT = 0x7fffffff
/**
 * Pairs of address in the whole memory and old value. An operation changes fewer words than this. One change can wake every
 * `epoll` for everything that it watches, which is half of them. The other half is for what else it changes. A power of two,
 * because Rust cuts an index to it.
 */
export const UNDO_PAIRS = 16384
/**
 * Names that one bucket of the name table can have. There are as many buckets as names, so by chance it is hardly ever
 * more than eight. A program can choose names for one bucket, and every lookup there would take long under the lock.
 */
export const BUCKET_NAMES = 64
/** Pages one operation may take or free, which bounds its undo log. */
export const STEP_PAGES = 256
/** Pages that one step of a long write fills. Copying them takes about as long as freeing `STEP_PAGES`. */
export const WRITE_PAGES = 64
/** The same where the bytes are copied before the lock is taken. Up to so many pages a write is one change. */
export const LONG_WRITE_PAGES = 1024
/** Places in its map that one step looks at, when most of them are holes. */
export const STEP_LOOKS = 16384
/** A counter per inode slot. Only a change that can remove backing invalidates an allocation in progress. */
export const INODE_LOSS_WORDS = 1

export interface Sizes {
  readonly inodes: number
  readonly dentries: number
  readonly handles: number
  readonly pages: number
  /** How many can ask the disk for something at the same time. One for each Worker number is enough where a Worker waits for its answer. */
  readonly loads?: number
}
export interface Layout extends Sizes {
  /** Where the store begins in the shared memory. All other offsets count from here. */
  readonly base: number
  /** The log, right behind the last of `Head.LOADS`. */
  readonly undo: number
  readonly buckets: number
  readonly bucketMask: number
  readonly inode: number
  readonly dentry: number
  readonly handle: number
  readonly losses: number
  /**
   * One bit for each inode's row. Such a row must not leave memory, though nobody has the file open: somebody outside of
   * the store knows the file by its row, as those who watch it do.
   */
  readonly stays: number
  readonly pageTable: number
  /** Word index of page 0. Page 0 is never handed out. */
  readonly page: number
  readonly bytes: number
}
const BITS = 32
/** The word with the bit of `row` in the table `stays`, and that bit. */
export const stayWord = (at: Layout, row: number): number => at.stays + (row >>> 5)
export const stayBit = (row: number): number => 1 << (row & (BITS - 1))
export const isStaying = (w: Int32Array, at: Layout, row: number): boolean =>
  (w[stayWord(at, row)]! & stayBit(row)) !== 0
export function layoutOf(sizes: Sizes, base = 0): Layout {
  const buckets = 2 ** Math.ceil(Math.log2(sizes.dentries))
  const undo = Head.LOADS + (sizes.loads ?? MAX_WORKERS) * LoadField.WORDS
  const hash = undo + UNDO_PAIRS * 2
  const inode = hash + buckets
  const dentry = inode + sizes.inodes * InodeField.WORDS
  const handle = dentry + sizes.dentries * DentryField.WORDS
  const losses = handle + sizes.handles * HandleField.WORDS
  const stays =
    losses + Math.ceil((sizes.inodes * INODE_LOSS_WORDS) / PageField.WORDS) * PageField.WORDS
  const pageTable = stays + Math.ceil(sizes.inodes / (BITS * PageField.WORDS)) * PageField.WORDS
  const end = pageTable + sizes.pages * PageField.WORDS
  const page = Math.ceil(end / PAGE_WORDS) * PAGE_WORDS
  return {
    ...sizes,
    base,
    undo,
    buckets: hash,
    bucketMask: buckets - 1,
    inode,
    dentry,
    handle,
    losses,
    stays,
    pageTable,
    page,
    bytes: (page + sizes.pages * PAGE_WORDS) * 4,
  }
}
/** Names in use and the directories above them need rows in memory together. */
export const LAB_SIZES: Sizes = { inodes: 8192, dentries: 16_384, handles: 4096, pages: 4096 }
