/** What each instance of the Rust module has to itself in the shared memory, in bytes. No program can reach it. */
import { MASK_WORDS, PAGE_OWNER } from "../core-ts/combined/kernel/layout.ts"
import { MAX_INOTIFY } from "../core-ts/terminals/kernel/rows.ts"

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
/** Processes to wake once the lock is given back, a bit each, and a word each for whoever waits for the end of the system and who watches the servers. */
const WAKES = Math.ceil((KEPT_AT + (KEPT_BYTES << KEPT_BITS)) / ALIGNED) * ALIGNED
const WAKES_SYSTEM = WAKES + MASK_WORDS * 4
const WAKES_LISTENERS = WAKES_SYSTEM + 4
/** The page, when it watches files, with a bit for each `Inotify`, and before that whether there is any. */
const WAKES_PAGE = WAKES_LISTENERS + 4
const WAKES_WATCHERS = WAKES_PAGE + 4
/** Whether any of these is there. */
const ANY_WAKES = WAKES_WATCHERS + (MAX_INOTIFY / 32) * 4
/** Where the last step of a read left the position of its file, eight bytes. */
const POSITION = Math.ceil((ANY_WAKES + 4) / 8) * 8
/** How long the text on the stage is. */
const TEXT_END = POSITION + 8
/** Whether a call has found the lock taken. */
const HAS_WAITED = TEXT_END + 4
/** How much text of links was read that no program has paid for yet. */
const LINKED = HAS_WAITED + 4
/** The texts that wait while a link behind which they go on is read, two words each. No path follows more than 40 links. */
const TRAIL = LINKED + 4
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
/** With an answer of the same name, eight bytes each: when a call that waits looks again, and how long it may wait. */
const LOOK_AT = Math.ceil((FIRST_WOKEN + 4) / 8) * 8
const LIMIT = LOOK_AT + 8
/** The second text of a call that has two, while the first path is followed. */
const ASIDE = Math.ceil((LIMIT + 8) / ALIGNED) * ALIGNED
/** Hints: under which name a directory was found the last time. */
const NAMED = ASIDE + PATH_ROOM
const NAMES_KEPT = 256
const BYTES = Math.ceil((NAMED + NAMES_KEPT * 4) / ALIGNED) * ALIGNED

export const AREA = {
  STAGE: PATHS,
  STAGE_BYTES,
  WAKES,
  WAKES_SYSTEM,
  WAKES_LISTENERS,
  WAKES_PAGE,
  WAKES_WATCHERS,
  ANY_WAKES,
  POSITION,
  TEXT_END,
  HAS_WAITED,
  LINKED,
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
  LOOK_AT,
  LIMIT,
  ASIDE,
  NAMED,
  NAMES_KEPT,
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
