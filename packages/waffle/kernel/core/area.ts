/** What each instance of the Rust module has to itself in the shared memory, in bytes. No program can reach it. */
import { MASK_WORDS, PAGE_OWNER } from "../core-ts/combined/kernel/layout.ts"

const ALIGNED = 64
/** The Workers that run programs, and the page, which has the number after theirs. The disk Worker has no instance. */
export const COUNT = PAGE_OWNER + 1
/** The longest path that Rust takes, and room after it for the vector steps of a search and for whole pieces of a link's text. */
const PATH_BYTES = 4096
const LONGEST_PATH = PATH_BYTES - 1
const PATH_ROOM = PATH_BYTES + ALIGNED
/** Results that go back in more than one register, and the word whose store orders loads. */
const OUT = 0
const FENCE = 56
/** Bytes on their way between a program and the tables, in the place of the paths: no call has both. */
const STAGE_BYTES = 8192
/** The path of a call, and what a link on the way says. */
const PATHS = ALIGNED
const KEPT_AT = PATHS + 2 * PATH_ROOM
/** Paths a Worker remembers. */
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
  WORDS: 40,
} as const
const KEPT_BYTES = KEPT.WORDS * 4
/** Processes to wake once the lock is given back, a bit each, and a word for whoever waits for the end of the system. */
const WAKES = Math.ceil((KEPT_AT + (KEPT_BYTES << KEPT_BITS)) / ALIGNED) * ALIGNED
const WAKES_SYSTEM = WAKES + MASK_WORDS * 4
/** Whether any of these is there. */
const ANY_WAKES = WAKES_SYSTEM + 4
/** Where the last step of a read left the position of its file, eight bytes. */
const POSITION = Math.ceil((ANY_WAKES + 4) / 8) * 8
/** How long the text on the stage is. */
const TEXT_END = POSITION + 8
/** Whether a call has found the lock taken. */
const HAS_WAITED = TEXT_END + 4
/** How much text of links was read that no program has paid for yet. */
const LINKED = HAS_WAITED + 4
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
/** The process that was woken first when this Worker last woke several at once. */
const FIRST_WOKEN = REST + 4
/**
 * For the pages that this Worker has taken for a long write: where the bytes of the program begin in the first one, how many
 * JavaScript has copied, and the page where it goes on. Only the kernel writes the first word, and nobody but JavaScript counts.
 */
const HELD_FROM = FIRST_WOKEN + 4
const COPIED = HELD_FROM + 4
const COPY_TO = COPIED + 4
/** What the disk has to bring before a call can be made: a row, a first page and how many, as in a row of `LOADS`. */
const NEED_OF = COPY_TO + 4
const NEED_FIRST = NEED_OF + 4
const NEED_COUNT = NEED_FIRST + 4
/** With an answer of the same name, eight bytes each: when a call that waits looks again, and how long it may wait. */
const LOOK_AT = Math.ceil((NEED_COUNT + 4) / 8) * 8
const LIMIT = LOOK_AT + 8
/** The thread whose question to the page counts for the call that is being made, and the name that a call has missed, see `asks.rs`. */
const ASKER = LIMIT + 8
const WANTED = ASKER + 4
/** Its directory, the number of that file, the hash of the name, and where its bytes are and how many. A word each. */
export const WANTED_NAME = { DIRECTORY: 0, FILE: 1, HASH: 2, TEXT: 3, LENGTH: 4, WORDS: 5 } as const
/** The second text of a call that has two, while the first path is followed. */
const ASIDE = Math.ceil((WANTED + WANTED_NAME.WORDS * 4) / ALIGNED) * ALIGNED
const BYTES = ASIDE + PATH_ROOM

export const AREA = {
  STAGE: PATHS,
  STAGE_BYTES,
  WAKES,
  WAKES_SYSTEM,
  ANY_WAKES,
  POSITION,
  TEXT_END,
  HAS_WAITED,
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
  FIRST_WOKEN,
  HELD_FROM,
  COPIED,
  COPY_TO,
  NEED_OF,
  NEED_FIRST,
  NEED_COUNT,
  LOOK_AT,
  LIMIT,
  ASKER,
  WANTED,
  ASIDE,
  COUNT,
  PATH_BYTES,
  LONGEST_PATH,
  PATH_ROOM,
  OUT,
  FENCE,
  PATHS,
  KEPT: KEPT_AT,
  KEPT_BITS,
  KEPT_BYTES,
  BYTES,
} as const
const AREAS_BYTES = COUNT * BYTES

/** What the page has in the place of a program's memory, for the paths and bytes of one call, see `page.ts`. */
const ROOM_ANSWER = 1024
export const ROOM = {
  /** Behind the areas. */
  FROM: AREAS_BYTES,
  /** What the kernel answers, and lists of pieces. */
  ANSWER: 0,
  PATH: ROOM_ANSWER,
  /** For a call with two paths. */
  OTHER_PATH: ROOM_ANSWER + PATH_ROOM,
  DATA: ROOM_ANSWER + 2 * PATH_ROOM,
  BYTES: ROOM_ANSWER + 2 * PATH_ROOM + STAGE_BYTES,
} as const
