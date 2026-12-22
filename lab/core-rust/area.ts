/** What each Worker's instance of the Rust module has to itself in the shared memory, in bytes. No program can reach it. */
const ALIGNED = 64
/** Workers that run programs. The page and the disk Worker have no instance. */
const COUNT = 64
/** The longest path that Rust takes, and room after it for the vector steps of a search. */
const PATH_BYTES = 4096
const LONGEST_PATH = PATH_BYTES - 1
const PATH_ROOM = PATH_BYTES + ALIGNED
/** Results that go back in more than one register, and the word whose store orders loads. */
const OUT = 0
const FENCE = 56
/** Set by a Worker that was told to stop inside a call. Only for tests. */
const STUCK = 60
/** One name, for `O_CREAT`. */
const NAME = ALIGNED
const NAME_ROOM = 256 + ALIGNED
const PATHS = NAME + NAME_ROOM
/** Two paths: a link's text goes into the one that is not being read. */
const KEPT_AT = PATHS + 2 * PATH_ROOM
/** Paths a Worker remembers. */
const KEPT_BITS = 9
/** One remembered path, in words. The path itself has 64 bytes, and then comes what `stat` answers for `SEQ` of its inode. */
export const KEPT = { VERSION: 0, START: 1, LENGTH: 2, HOLDS: 3, INO: 4, UID: 5, GID: 6, SEQ: 7, PATH: 8, FOUND: 24, WORDS: 40 } as const
const KEPT_BYTES = KEPT.WORDS * 4
const BYTES = Math.ceil((KEPT_AT + (KEPT_BYTES << KEPT_BITS)) / ALIGNED) * ALIGNED

export const AREA = { COUNT, PATH_BYTES, LONGEST_PATH, PATH_ROOM, OUT, FENCE, STUCK, NAME, PATHS, KEPT: KEPT_AT, KEPT_BITS, KEPT_BYTES, BYTES } as const
export const AREAS_BYTES = COUNT * BYTES
