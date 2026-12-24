/** What each instance of the Rust module has to itself in the shared memory, in bytes. No program can reach it. */
import { MASK_WORDS, PAGE_OWNER } from "../core-ts/combined/kernel/layout.ts"

const ALIGNED = 64
/** The Workers that run programs, and the page, which has the number after theirs. The disk Worker has no instance. */
export const COUNT = PAGE_OWNER + 1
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
/** Processes to wake once the lock is given back, a bit each, and a word for whoever waits for the end of the system. */
const WAKES = Math.ceil((KEPT_AT + (KEPT_BYTES << KEPT_BITS)) / ALIGNED) * ALIGNED
const WAKES_SYSTEM = WAKES + MASK_WORDS * 4
/** Whether any of these is there. */
const ANY_WAKES = WAKES_SYSTEM + 4
/** Where the last step of a read left the position of its file, eight bytes. */
const POSITION = Math.ceil((ANY_WAKES + 4) / 8) * 8
/** How long the text on the stage is. */
const TEXT_END = POSITION + 8
/** With an answer of the same name, eight bytes each: when a call that waits looks again, and how long it may wait. */
const LOOK_AT = TEXT_END + 8
const LIMIT = LOOK_AT + 8
const BYTES = Math.ceil((LIMIT + 8) / ALIGNED) * ALIGNED

export const AREA = {
  STAGE: PATHS,
  STAGE_BYTES,
  WAKES,
  WAKES_SYSTEM,
  ANY_WAKES,
  POSITION,
  TEXT_END,
  LOOK_AT,
  LIMIT,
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
