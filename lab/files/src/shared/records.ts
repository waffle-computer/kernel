import { FileType } from "../store.ts"
import { DentryField as D, fileAt, INLINE_NAME_WORDS, InodeField as I, type Layout, NAME_LENGTH, NO_CUT, ON_DISK, OVERFLOW_WORDS, OverflowField as O } from "./layout.ts"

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
  /** file, count, then what a symbolic link says. */
  TEXT: 5,
  /** file, first page, count, first block, then a checksum per page. The contents were written with this group. */
  PLACED: 6,
} as const

/** An inode on disk. Zeros at the end are left out. Times are whole seconds, then nanoseconds with two more bits of seconds. */
export const Saved = {
  /** Type in the high half, permission bits in the low one. */
  MODE: 0,
  /** 0 for a file that is open but has no name any more. The next mount drops it. */
  NLINK: 1,
  SIZE: 2, MTIME: 3, CTIME: 5, ATIME: 7, UID: 9, GID: 10, SIZE_HIGH: 11,
  /** Of anything but a directory: a device number, or a program of the system image plus one, whose contents are there. */
  DEVICE: 12,
  /** Of a directory: where it is, the cookie of the next name, and how many names it has. */
  PARENT: 13, COOKIE: 14, COUNT: 15,
  WORDS: 16,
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
const NANOS = 1e9
const NANO_BITS = 30
const EARLIEST = -(2 ** 31)
const LATEST = 2 ** 34 - 2 ** 31 - 1

function putTime(m: Int32Array, at: number, ms: number): void {
  let seconds = Math.min(Math.max(Math.floor(ms / 1000), EARLIEST), LATEST)
  let nanos = Math.round((ms - seconds * 1000) * 1e6)
  if (nanos >= NANOS) {
    seconds++
    nanos = 0
  }
  m[at] = seconds
  m[at + 1] = Math.max(0, nanos) | (((seconds - (seconds | 0)) / HIGH) << NANO_BITS)
}
/** Milliseconds, with a fraction. */
export function timeAt(m: Int32Array, at: number): number {
  const extra = m[at + 1]!
  return (m[at]! + (extra >>> NANO_BITS) * HIGH) * 1000 + (extra & ((1 << NANO_BITS) - 1)) / 1e6
}

const inode = new Int32Array(Saved.WORDS)
/** Take an inode from its table. `f` is the same memory as doubles. */
export function putInode(out: Words, w: Int32Array, f: Float64Array, at: Layout, ino: number, cut: number): void {
  const r = at.inode + ino * I.WORDS
  const size = f[(r + I.SIZE) >> 1]!
  inode[Saved.MODE] = w[r + I.MODE]!
  inode[Saved.NLINK] = w[r + I.NLINK]!
  inode[Saved.SIZE] = size | 0
  inode[Saved.SIZE_HIGH] = Math.floor(size / HIGH)
  putTime(inode, Saved.MTIME, f[(r + I.MTIME) >> 1]!)
  putTime(inode, Saved.CTIME, f[(r + I.CTIME) >> 1]!)
  putTime(inode, Saved.ATIME, f[(r + I.ATIME) >> 1]!)
  inode[Saved.UID] = w[r + I.UID]!
  inode[Saved.GID] = w[r + I.GID]!
  // The same word in memory.
  const isDirectory = w[r + I.MODE]! >>> TYPE_SHIFT === FileType.DIR
  inode[Saved.DEVICE] = isDirectory ? 0 : w[r + I.AUX]!
  // One that was removed has none any more.
  inode[Saved.PARENT] = isDirectory && w[r + I.NLINK] !== 0 ? fileAt(w, at, w[r + I.PARENT]!) : 0
  inode[Saved.COOKIE] = w[r + I.COOKIE]!
  inode[Saved.COUNT] = isDirectory ? w[r + I.COUNT]! : 0
  let count: number = Saved.WORDS
  while (inode[count - 1] === 0) count--
  const to = out.room(INODE_HEAD + count)
  out.words.set([Record.INODE, fileAt(w, at, ino), cut, count], to)
  out.words.set(inode.subarray(0, count), to + INODE_HEAD)
}

/**
 * The way back: a row at `r` of `m`, which `f` shows as doubles, for a file whose inode the tree has. What depends on
 * other rows is still missing: where a directory is, and how many names of a file are in memory.
 */
export function takeInode(words: Int32Array, from: number, length: number, m: Int32Array, f: Float64Array, r: number, file: number): void {
  inode.fill(0)
  for (let i = 0; i < length; i++) inode[i] = words[from + i]!
  const isDirectory = inode[Saved.MODE]! >>> TYPE_SHIFT === FileType.DIR
  m[r + I.MODE] = inode[Saved.MODE]!
  m[r + I.UID] = inode[Saved.UID]!
  m[r + I.GID] = inode[Saved.GID]!
  m[r + I.NLINK] = inode[Saved.NLINK]!
  f[(r + I.SIZE) >> 1] = inode[Saved.SIZE_HIGH]! * HIGH + (inode[Saved.SIZE]! >>> 0)
  f[(r + I.ATIME) >> 1] = timeAt(inode, Saved.ATIME)
  f[(r + I.MTIME) >> 1] = timeAt(inode, Saved.MTIME)
  f[(r + I.CTIME) >> 1] = timeAt(inode, Saved.CTIME)
  m[r + I.COOKIE] = inode[Saved.COOKIE]!
  m[r + I.AUX] = inode[Saved.DEVICE]!
  m[r + I.COUNT] = inode[Saved.COUNT]!
  m[r + I.ABSENT] = isDirectory && inode[Saved.COUNT]! > 0 ? 1 : 0
  m[r + I.FILE] = file | ON_DISK
  m[r + I.CUT] = NO_CUT
}

export function putEntry(out: Words, w: Int32Array, at: Layout, d: number): void {
  const r = at.dentry + d * D.WORDS
  const length = w[r + D.LENGTH]! & NAME_LENGTH
  const count = (length + 3) >> 2
  const child = w[r + D.CHILD]!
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

/** Every run of pages whose contents were written with this group, until `use` returns false. */
export function everyPlaced(words: Int32Array, use: (block: number, count: number, sums: Int32Array) => boolean): boolean {
  for (let at = 0; at < words.length; at += lengthOf(words, at)) {
    if (words[at] !== Record.PLACED) continue
    const count = words[at + 3]!
    if (!use(words[at + 4]!, count, words.subarray(at + PLACED_HEAD, at + PLACED_HEAD + count))) return false
  }
  return true
}
