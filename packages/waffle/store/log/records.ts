/**
 * What the log says. Every record is a final state, not a step. Words follow the kind. The names of files are numbers,
 * those of names the directory and a cookie.
 */
export const Record = {
  /** file. It is gone, with everything it had. */
  DROP: 1,
  /** directory, cookie. The name is gone. */
  UNENTRY: 2,
  /** file, cut, count, then `count` words of `Saved`. Pages from `cut` on are gone. */
  INODE: 3,
  /** directory, cookie, count, then `count` words: `SavedName` and the name. */
  ENTRY: 4,
  /** file, count, then what a symbolic link says, or the hash of a file's contents that are not in the volume. */
  TEXT: 5,
  /** file, first page, count, first block, then a checksum per page. The contents were written with this group. */
  PLACED: 6,
} as const

/** An inode on disk. Zeros at the end are left out. A time is two words, as in memory. */
export const Saved = {
  /** Type in the high half, permission bits in the low one. */
  MODE: 0,
  /** 0 for a file that is open but has no name any more. The next mount drops it. */
  NLINK: 1,
  SIZE: 2,
  ATIME: 3,
  MTIME: 5,
  CTIME: 7,
  UID: 9,
  GID: 10,
  /** Of a directory: where it is, the cookie of the next name, and how many names it has. */
  PARENT: 11,
  COOKIE: 12,
  COUNT: 13,
  /** Of anything else: when the contents changed last, or 0 when that is `MTIME`. */
  CONTENTS: 11,
  SIZE_HIGH: 13,
  /** And of a device its number, or of a file `HAS_SOURCE` or 0. With 0 it has no text any more. */
  AUX: 14,
  WORDS: 15,
} as const

/** A name on disk: the file, its type above the length in bytes, then the bytes. */
export const SavedName = { CHILD: 0, LENGTH: 1, NAME: 2 } as const

export const TYPE_SHIFT = 16

export const INODE_HEAD = 4

export const ENTRY_HEAD = 4

export const TEXT_HEAD = 3

export const PLACED_HEAD = 5

/** Words that grow. */
export class Words {
  words = new Int32Array(1 << 10)
  used = 0
  /** Where `count` more words go. `words` may be another array afterwards, so ask first and write second. */
  room(count: number): number {
    const at = this.used
    if (at + count > this.words.length) {
      const larger = new Int32Array(Math.max(this.words.length * 2, at + count))
      larger.set(this.words.subarray(0, at))
      this.words = larger
    }
    this.used = at + count
    return at
  }
  push(...values: number[]): void {
    const at = this.room(values.length)
    this.words.set(values, at)
  }
  /** What was put in, and start again. */
  taken(): Int32Array {
    const out = this.words.slice(0, this.used)
    this.used = 0
    return out
  }
}

export const TIME_WORDS = 2

/** Pages of one file that lie next to each other on disk too, as one record. */
export class PlacedRun {
  private at = -1
  private file = 0
  private index = 0
  private block = 0
  private count = 0
  constructor(private readonly out: Words) {}
  add(file: number, index: number, block: number, sum: number): void {
    const follows =
      this.at >= 0 &&
      file === this.file &&
      index === this.index + this.count &&
      block === this.block + this.count
    if (!follows) {
      this.at = this.out.room(PLACED_HEAD)
      this.out.words.set([Record.PLACED, file, index, 0, block], this.at)
      Object.assign(this, { file, index, block, count: 0 })
    }
    const at = this.out.room(1)
    this.out.words[at] = sum
    this.out.words[this.at + 3] = ++this.count
  }
}

function lengthOf(words: Int32Array, at: number): number {
  switch (words[at]!) {
    case Record.DROP:
      return 2
    case Record.UNENTRY:
      return 3
    case Record.INODE:
      return INODE_HEAD + words[at + 3]!
    case Record.ENTRY:
      return ENTRY_HEAD + words[at + 3]!
    case Record.TEXT:
      return TEXT_HEAD + words[at + 2]!
    case Record.PLACED:
      return PLACED_HEAD + words[at + 3]!
    default:
      throw new Error(`log record ${words[at]} at ${at}`)
  }
}

/** What to do with each record. `at` is where its last part begins, `count` how many words that has. */
export interface Changes {
  drop(file: number): void
  unname(directory: number, cookie: number): void
  inode(file: number, cut: number, words: Int32Array, at: number, count: number): void
  name(directory: number, cookie: number, words: Int32Array, at: number, count: number): void
  text(file: number, words: Int32Array, at: number, count: number): void
  placed(
    file: number,
    index: number,
    block: number,
    words: Int32Array,
    at: number,
    count: number,
  ): void
}

export function eachRecord(words: Int32Array, to: Changes): void {
  for (let at = 0; at < words.length; at += lengthOf(words, at)) hand(words, at, to)
}

function hand(words: Int32Array, at: number, to: Changes): void {
  const a = words[at + 1]!
  const b = words[at + 2]!
  const c = words[at + 3]!
  switch (words[at]!) {
    case Record.DROP:
      return to.drop(a)
    case Record.UNENTRY:
      return to.unname(a, b)
    case Record.INODE:
      return to.inode(a, b, words, at + INODE_HEAD, c)
    case Record.ENTRY:
      return to.name(a, b, words, at + ENTRY_HEAD, c)
    case Record.TEXT:
      return to.text(a, words, at + TEXT_HEAD, b)
    default:
      return to.placed(a, b, words[at + 4]!, words, at + PLACED_HEAD, c)
  }
}
