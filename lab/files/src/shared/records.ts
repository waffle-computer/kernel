import { FileType } from "../store.ts"
import { DentryField as D, INLINE_NAME_WORDS, InodeField as I, type Layout, NAME_LENGTH, NO_CUT, OVERFLOW_WORDS, OverflowField as O } from "./layout.ts"
import type { Places } from "./places.ts"

/**
 * What the log says. Every record is a final state, not a step: applying one twice, or an older one before it,
 * ends the same. Words follow the kind.
 */
export const Record = {
  /** ino. The file is gone. */
  DROP: 1,
  /** parent, cookie. The name is gone. */
  UNENTRY: 2,
  /** ino, cut, then the words that `KEPT` names: pages from `cut` on are gone. The cookie is 0 for anything but a directory. */
  INODE: 3,
  /** parent, cookie, child, length, then the name. */
  ENTRY: 4,
  /** ino, length, then what a symbolic link says. It is needed during path walks, so it stays with the names. */
  TEXT: 5,
  /** ino, index, count, block, then a checksum per page. Written and flushed before this group. */
  PLACED: 6,
  /** The same, but the contents were written with this group. */
  FRESH: 7,
} as const
/** Words of an inode as the log keeps them, before the cookie. */
const KEPT = [
  I.MODE, I.UID, I.GID, I.NLINK, I.SIZE, I.SIZE + 1, I.ATIME, I.ATIME + 1, I.MTIME, I.MTIME + 1, I.CTIME, I.CTIME + 1,
  I.BORN, I.BORN + 1, I.VERSION, I.VERSION + 1, I.PARENT,
] as const
const INODE_HEAD = 3
const INODE_WORDS = INODE_HEAD + KEPT.length + 1
const PLACED_WORDS = 5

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

export function putInode(out: Words, w: Int32Array, at: Layout, ino: number, cut: number): void {
  const r = at.inode + ino * I.WORDS
  const to = out.room(INODE_WORDS)
  const m = out.words
  m[to] = Record.INODE
  m[to + 1] = ino
  m[to + 2] = cut
  for (let i = 0; i < KEPT.length; i++) m[to + INODE_HEAD + i] = w[r + KEPT[i]!]!
  m[to + INODE_WORDS - 1] = w[r + I.MODE]! >>> 16 === FileType.DIR ? w[r + I.COOKIE]! : 0
}

export function putEntry(out: Words, w: Int32Array, at: Layout, d: number): void {
  const r = at.dentry + d * D.WORDS
  const length = w[r + D.LENGTH]! & NAME_LENGTH
  const count = (length + 3) >> 2
  const to = out.room(5 + count)
  const m = out.words
  m[to] = Record.ENTRY
  m[to + 1] = w[r + D.PARENT]!
  m[to + 2] = w[r + D.COOKIE]!
  m[to + 3] = w[r + D.CHILD]!
  m[to + 4] = length
  if (count <= INLINE_NAME_WORDS) {
    for (let i = 0; i < count; i++) m[to + 5 + i] = w[r + D.NAME + i]!
    return
  }
  let slot = w[r + D.NAME]!
  for (let i = 0; i < count; i++) {
    if (i > 0 && i % OVERFLOW_WORDS === 0) slot = w[at.dentry + slot * D.WORDS + O.NEXT]!
    m[to + 5 + i] = w[at.dentry + slot * D.WORDS + O.NAME + (i % OVERFLOW_WORDS)]!
  }
}

export function putText(out: Words, w: Int32Array, page: number, ino: number, length: number): void {
  const count = (length + 3) >> 2
  const to = out.room(3 + count)
  out.words.set([Record.TEXT, ino, length], to)
  out.words.set(w.subarray(page, page + count), to + 3)
}

/** Pages of one file that lie next to each other on disk too, as one record. */
export class PlacedRun {
  private at = -1
  private ino = 0
  private index = 0
  private block = 0
  private count = 0
  constructor(
    private readonly out: Words,
    private readonly kind: number,
  ) {}
  add(ino: number, index: number, block: number, sum: number): void {
    const follows = this.at >= 0 && ino === this.ino && index === this.index + this.count && block === this.block + this.count
    if (!follows) {
      this.at = this.out.room(PLACED_WORDS)
      this.out.words.set([this.kind, ino, index, 0, block], this.at)
      Object.assign(this, { ino, index, block, count: 0 })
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
    case Record.INODE: return INODE_WORDS
    case Record.ENTRY: return 5 + ((words[at + 4]! + 3) >> 2)
    case Record.TEXT: return 3 + ((words[at + 2]! + 3) >> 2)
    case Record.PLACED: case Record.FRESH: return PLACED_WORDS + words[at + 3]!
    default: throw new Error(`log record ${words[at]} at ${at}`)
  }
}

export interface SavedName { readonly child: number; readonly name: Uint8Array }
/** What the log has said so far. The inodes go straight to their table in shared memory. */
export interface Replay {
  readonly w: Int32Array
  readonly at: Layout
  readonly places: Places
  /** By directory, then by position in it. */
  readonly names: Map<number, Map<number, SavedName>>
  readonly texts: Map<number, Uint8Array>
}

export function replay(to: Replay, words: Int32Array): void {
  const bytes = new Uint8Array(words.buffer, words.byteOffset, words.byteLength)
  for (let at = 0; at < words.length; at += lengthOf(words, at)) apply(to, words, bytes, at)
}

function apply(to: Replay, words: Int32Array, bytes: Uint8Array, at: number): void {
  const a = words[at + 1]!
  const b = words[at + 2]!
  const c = words[at + 3]!
  const d = words[at + 4]!
  switch (words[at]) {
    case Record.DROP:
      to.w[to.at.inode + a * I.WORDS + I.MODE] = 0
      to.places.cut(a, 0, () => {})
      to.names.delete(a)
      to.texts.delete(a)
      return
    case Record.UNENTRY:
      to.names.get(a)?.delete(b)
      return
    case Record.INODE: return applyInode(to, words, at, a)
    case Record.ENTRY: {
      const names = to.names.get(a) ?? new Map<number, SavedName>()
      to.names.set(a, names)
      names.set(b, { child: c, name: bytes.slice((at + 5) * 4, (at + 5) * 4 + d) })
      return
    }
    case Record.TEXT:
      to.texts.set(a, bytes.slice((at + 3) * 4, (at + 3) * 4 + b))
      return
    default:
      for (let i = 0; i < c; i++) to.places.set(a, b + i, d + i, words[at + PLACED_WORDS + i]!)
  }
}

function applyInode(to: Replay, words: Int32Array, at: number, ino: number): void {
  if (ino >= to.at.inodes) throw new Error("the volume has more files than the table")
  const r = to.at.inode + ino * I.WORDS
  for (let i = 0; i < KEPT.length; i++) to.w[r + KEPT[i]!] = words[at + INODE_HEAD + i]!
  to.w[r + I.COOKIE] = words[at + INODE_WORDS - 1]!
  const cut = words[at + 2]!
  if (cut !== NO_CUT) to.places.cut(ino, cut, () => {})
}

/** Every page whose contents were written with this group. False as soon as `isGood` says so of one. */
export function everyFresh(words: Int32Array, isGood: (block: number, count: number, sums: Int32Array) => boolean): boolean {
  for (let at = 0; at < words.length; at += lengthOf(words, at)) {
    if (words[at] !== Record.FRESH) continue
    const count = words[at + 3]!
    if (!isGood(words[at + 4]!, count, words.subarray(at + PLACED_WORDS, at + PLACED_WORDS + count))) return false
  }
  return true
}
