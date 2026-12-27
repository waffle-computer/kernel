import { FileType, SOURCE_WORDS } from "../store.ts"
import { DentryField as D, fileAt, HAS_SOURCE, INLINE_NAME_WORDS, InodeField as I, type Layout, ModeFlag, NAME_LENGTH, NO_CUT, ON_DISK, OVERFLOW_WORDS, OverflowField as O } from "./layout.ts"
import { savedChild } from "./mounts.ts"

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
  SIZE: 2, ATIME: 3, MTIME: 5, CTIME: 7, UID: 9, GID: 10,
  /** Of a directory: where it is, the cookie of the next name, and how many names it has. */
  PARENT: 11, COOKIE: 12, COUNT: 13,
  /** Of anything else: when the contents changed last, or 0 when that is `MTIME`. */
  CONTENTS: 11, SIZE_HIGH: 13,
  /** And of a device its number, or of a file `HAS_SOURCE` or 0. With 0 it has no text any more. */
  AUX: 14,
  WORDS: 15,
} as const
/** A name on disk: the file, its type above the length in bytes, then the bytes. */
export const SavedName = { CHILD: 0, LENGTH: 1, NAME: 2 } as const
export const TYPE_SHIFT = 16

const INODE_HEAD = 4
const ENTRY_HEAD = 4
const TEXT_HEAD = 3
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

const HIGH = 2 ** 32
export const TIME_WORDS = 2
/** All three, which stand in the same order in memory. */
const TIMES_WORDS = 3 * TIME_WORDS

const inode = new Int32Array(Saved.WORDS)
const isDirectoryMode = (mode: number): boolean => mode >>> TYPE_SHIFT === FileType.DIR

/** Take an inode from its table. `f` is the same memory as doubles. */
export function putInode(out: Words, w: Int32Array, f: Float64Array, at: Layout, ino: number, cut: number): void {
  const r = at.inode + ino * I.WORDS
  const size = f[(r + I.SIZE) >> 1]!
  inode.fill(0)
  const mode = w[r + I.MODE]!
  inode[Saved.MODE] = mode >>> TYPE_SHIFT === FileType.FILE ? mode & ~ModeFlag.MEMORY_OBJECT : mode
  inode[Saved.NLINK] = w[r + I.NLINK]!
  inode[Saved.SIZE] = size | 0
  for (let i = 0; i < TIMES_WORDS; i++) inode[Saved.ATIME + i] = w[r + I.ATIME + i]!
  inode[Saved.UID] = w[r + I.UID]!
  inode[Saved.GID] = w[r + I.GID]!
  if (isDirectoryMode(w[r + I.MODE]!)) putDirectory(w, at, r)
  else putFile(w, r, size)
  let count: number = Saved.WORDS
  while (inode[count - 1] === 0) count--
  const to = out.room(INODE_HEAD + count)
  out.words.set([Record.INODE, fileAt(w, at, ino), cut, count], to)
  out.words.set(inode.subarray(0, count), to + INODE_HEAD)
}
function putDirectory(w: Int32Array, at: Layout, r: number): void {
  // One that was removed is in none any more.
  inode[Saved.PARENT] = w[r + I.NLINK] === 0 ? 0 : fileAt(w, at, w[r + I.PARENT]!)
  inode[Saved.COOKIE] = w[r + I.COOKIE]!
  inode[Saved.COUNT] = w[r + I.COUNT]!
}
function putFile(w: Int32Array, r: number, size: number): void {
  inode[Saved.SIZE_HIGH] = Math.floor(size / HIGH)
  const aux = w[r + I.AUX]!
  inode[Saved.AUX] = aux !== 0 && w[r + I.MODE]! >>> TYPE_SHIFT === FileType.FILE ? HAS_SOURCE : aux
  const isSame = w[r + I.CONTENTS] === w[r + I.MTIME] && w[r + I.CONTENTS + 1] === w[r + I.MTIME + 1]
  if (!isSame) for (let i = 0; i < TIME_WORDS; i++) inode[Saved.CONTENTS + i] = w[r + I.CONTENTS + i]!
}

/**
 * The way back: a row at `r` of `m`, which `f` shows as doubles, for a file whose inode the tree has. What depends on
 * other rows is still missing: where a directory is, and how many names of a file are in memory. `AUX` of a file is as on
 * disk, until its text has a slot.
 */
export function takeInode(words: Int32Array, from: number, length: number, m: Int32Array, f: Float64Array, r: number, file: number): void {
  inode.fill(0)
  for (let i = 0; i < length; i++) inode[i] = words[from + i]!
  m[r + I.MODE] = inode[Saved.MODE]!
  m[r + I.UID] = inode[Saved.UID]!
  m[r + I.GID] = inode[Saved.GID]!
  m[r + I.NLINK] = inode[Saved.NLINK]!
  for (let i = 0; i < TIMES_WORDS; i++) m[r + I.ATIME + i] = inode[Saved.ATIME + i]!
  m[r + I.FILE] = file | ON_DISK
  m[r + I.CUT] = NO_CUT
  const isDirectory = isDirectoryMode(inode[Saved.MODE]!)
  f[(r + I.SIZE) >> 1] = (isDirectory ? 0 : inode[Saved.SIZE_HIGH]!) * HIGH + (inode[Saved.SIZE]! >>> 0)
  if (isDirectory) {
    m[r + I.COOKIE] = inode[Saved.COOKIE]!
    m[r + I.COUNT] = inode[Saved.COUNT]!
    m[r + I.ABSENT] = inode[Saved.COUNT]! > 0 ? 1 : 0
    return
  }
  m[r + I.AUX] = inode[Saved.AUX]!
  const source = isContentsLeftOut() ? Saved.MTIME : Saved.CONTENTS
  for (let i = 0; i < TIME_WORDS; i++) m[r + I.CONTENTS + i] = inode[source + i]!
}
const isContentsLeftOut = (): boolean => inode[Saved.CONTENTS] === 0 && inode[Saved.CONTENTS + 1] === 0

export function putEntry(out: Words, w: Int32Array, at: Layout, d: number): void {
  const r = at.dentry + d * D.WORDS
  const length = w[r + D.LENGTH]! & NAME_LENGTH
  const count = (length + 3) >> 2
  const child = savedChild(w, at, w[r + D.CHILD]!)
  const type = w[at.inode + child * I.WORDS + I.MODE]! >>> 16
  const to = out.room(ENTRY_HEAD + SavedName.NAME + count)
  const m = out.words
  m.set([Record.ENTRY, fileAt(w, at, w[r + D.PARENT]!), w[r + D.COOKIE]!, SavedName.NAME + count, fileAt(w, at, child), (type << TYPE_SHIFT) | length], to)
  const name = to + ENTRY_HEAD + SavedName.NAME
  if (count <= INLINE_NAME_WORDS) {
    for (let i = 0; i < count; i++) m[name + i] = w[r + D.NAME + i]!
    return
  }
  copySlots(w, at, w[r + D.NAME]!, m, name, count)
}

/** What a link says. */
export function putText(out: Words, w: Int32Array, f: Float64Array, at: Layout, ino: number): void {
  const r = at.inode + ino * I.WORDS
  const count = Math.ceil(f[(r + I.SIZE) >> 1]! / 4)
  const to = out.room(TEXT_HEAD + count)
  out.words.set([Record.TEXT, fileAt(w, at, ino), count], to)
  copySlots(w, at, w[r + I.DIRECT]!, out.words, to + TEXT_HEAD, count)
}
/** What the contents of a file are that are not in the volume. */
export function putSource(out: Words, w: Int32Array, at: Layout, ino: number): void {
  const to = out.room(TEXT_HEAD + SOURCE_WORDS)
  out.words.set([Record.TEXT, fileAt(w, at, ino), SOURCE_WORDS], to)
  copySlots(w, at, w[at.inode + ino * I.WORDS + I.AUX]!, out.words, to + TEXT_HEAD, SOURCE_WORDS)
}
function copySlots(w: Int32Array, at: Layout, first: number, out: Int32Array, to: number, count: number): void {
  let slot = first
  for (let done = 0; done < count; done += OVERFLOW_WORDS) {
    const from = at.dentry + slot * D.WORDS + O.NAME
    out.set(w.subarray(from, from + Math.min(OVERFLOW_WORDS, count - done)), to + done)
    slot = w[at.dentry + slot * D.WORDS + O.NEXT]!
  }
}

/** Pages of one file that lie next to each other on disk too, as one record. */
export class PlacedRun {
  private at = -1
  private file = 0
  private index = 0
  private block = 0
  private count = 0
  constructor(private readonly out: Words) {}
  add(file: number, index: number, block: number, sum: number): void {
    const follows = this.at >= 0 && file === this.file && index === this.index + this.count && block === this.block + this.count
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
  switch (words[at]) {
    case Record.DROP: return 2
    case Record.UNENTRY: return 3
    case Record.INODE: return INODE_HEAD + words[at + 3]!
    case Record.ENTRY: return ENTRY_HEAD + words[at + 3]!
    case Record.TEXT: return TEXT_HEAD + words[at + 2]!
    case Record.PLACED: return PLACED_HEAD + words[at + 3]!
    default: throw new Error(`log record ${words[at]} at ${at}`)
  }
}

/** What to do with each record. `at` is where its last part begins, `count` how many words that has. */
export interface Changes {
  drop(file: number): void
  unname(directory: number, cookie: number): void
  inode(file: number, cut: number, words: Int32Array, at: number, count: number): void
  name(directory: number, cookie: number, words: Int32Array, at: number, count: number): void
  text(file: number, words: Int32Array, at: number, count: number): void
  placed(file: number, index: number, block: number, words: Int32Array, at: number, count: number): void
}

export function eachRecord(words: Int32Array, to: Changes): void {
  for (let at = 0; at < words.length; at += lengthOf(words, at)) hand(words, at, to)
}

function hand(words: Int32Array, at: number, to: Changes): void {
  const a = words[at + 1]!
  const b = words[at + 2]!
  const c = words[at + 3]!
  switch (words[at]) {
    case Record.DROP: return to.drop(a)
    case Record.UNENTRY: return to.unname(a, b)
    case Record.INODE: return to.inode(a, b, words, at + INODE_HEAD, c)
    case Record.ENTRY: return to.name(a, b, words, at + ENTRY_HEAD, c)
    case Record.TEXT: return to.text(a, words, at + TEXT_HEAD, b)
    default: return to.placed(a, b, words[at + 4]!, words, at + PLACED_HEAD, c)
  }
}
