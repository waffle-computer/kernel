/** What each Worker's instance of the Rust module has to itself in the shared memory, in bytes. No program can reach it. */
import { MASK_WORDS } from "../core-ts/combined/kernel/layout.ts"
import { MAX_INOTIFY } from "../core-ts/terminals/kernel/rows.ts"

const ALIGNED = 64
/** Workers that run programs. The page and the disk Worker have no instance. */
export const COUNT = 64
/** The longest path that Rust takes, and room after it for the vector steps of a search. */
const PATH_BYTES = 4096
const LONGEST_PATH = PATH_BYTES - 1
const PATH_ROOM = PATH_BYTES + ALIGNED
/** Results that go back in more than one register, and the word whose store orders loads. */
const OUT = 0
const FENCE = 56
/** Bytes on their way between a program and the tables, in the place of the paths: no call has both. */
const STAGE_BYTES = 8192
/** One name, for `O_CREAT`. */
const NAME = ALIGNED
const NAME_ROOM = 256 + ALIGNED
const PATHS = NAME + NAME_ROOM
/** Two paths: a link's text goes into the one that is not being read. */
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
/** The page, when it watches files, with a bit for each `Inotify`. */
const WAKES_WATCHERS = WAKES_LISTENERS + 4
/** Whether any of these is there. */
const ANY_WAKES = WAKES_WATCHERS + (MAX_INOTIFY / 32) * 4
/** Where the last step of a read left the position of its file, eight bytes. */
const POSITION = Math.ceil((ANY_WAKES + 4) / 8) * 8
/** How long the text on the stage is. */
const TEXT_END = POSITION + 8
/** Whether a call has found the lock taken. */
const HAS_WAITED = TEXT_END + 4
/** With an answer of the same name, eight bytes each: when a call that waits looks again, and how long it may wait. */
const LOOK_AT = HAS_WAITED + 4
const LIMIT = LOOK_AT + 8
/** Hints: under which name a directory was found the last time. */
const NAMED = LIMIT + 8
const NAMES_KEPT = 256
const BYTES = Math.ceil((NAMED + NAMES_KEPT * 4) / ALIGNED) * ALIGNED

export const AREA = {
  STAGE: PATHS,
  STAGE_BYTES,
  WAKES,
  WAKES_SYSTEM,
  WAKES_LISTENERS,
  WAKES_WATCHERS,
  ANY_WAKES,
  POSITION,
  TEXT_END,
  HAS_WAITED,
  LOOK_AT,
  LIMIT,
  NAMED,
  NAMES_KEPT,
  COUNT,
  PATH_BYTES,
  LONGEST_PATH,
  PATH_ROOM,
  OUT,
  FENCE,
  NAME,
  PATHS,
  KEPT: KEPT_AT,
  KEPT_BITS,
  KEPT_BYTES,
  BYTES,
} as const
export const AREAS_BYTES = COUNT * BYTES
