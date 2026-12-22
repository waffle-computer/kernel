/**
 * Path lookup straight from a program's memory: four bytes at a time, without a string. A Worker remembers whole paths
 * with their answers. Anything it has not seen goes name by name through the shared tables.
 */
import { DentryField as D, Head, InodeField as I, OverflowField as O } from "../../files/src/shared/layout.ts"
import { Errno, FileType } from "../../files/src/store.ts"
import { Of, placesOf } from "./at.ts"

/** Left to the general code. Never an inode or an errno. */
export const NOT_HERE = -0x30000

const SLASH = 47
const SLASHES = 0x2f2f2f2f
const LOWEST_BITS = 0x01010101
const HIGHEST_BITS = 0x80808080
const DOT = 0x2e
const DOT_DOT = 0x2e2e
const PRIME = 0x9e3779b1
const PRIME_2 = 0x85ebca77
const LONGEST = 4096
/** So many links in one path are followed, and so deep one within the other. What has more is rare, or a circle. */
const LINKS_MAX = 40
const DEEPEST = 8
/** Four bytes are read at once, so a path needs this much memory behind it. */
const SLACK = 8
const SEARCH_BY_ALL = 0o111

/** One remembered path. */
enum Entry {
  HASH = 0,
  FROM = 1,
  UID = 2,
  GID = 3,
  INO = 4,
  /** What `Head.NAMES` and `Head.MOVED` were before the lookup. */
  NAMES = 5,
  MOVED = 6,
  /** The length, and above it for which `follow` this is right. Only a link at the end makes a difference. */
  SHAPE = 7,
  PATH = 8,
  WORDS = 32,
}
const HOLDS = 256
const HOLDS_FOR_BOTH = 3 * HOLDS
const ENTRY_BITS = 10
const LONGEST_KEPT = (Entry.WORDS - Entry.PATH) * 4

const low = (bytes: number): number => (1 << (bytes << 3)) - 1

/** What a lookup needs besides the path, and what it leaves. In a typed array, because a number above 30 bits in a variable costs an allocation in V8. */
export enum Who {
  /** For whom. */
  UID = 0,
  GID = 1,
  /** The last answer is right for as long as `Head.MOVED` is this. */
  MOVED = 2,
  ENDS_IN_LINK = 3,
  LINKS = 4,
  /** Of the last name of a path, whose bytes are in `name`. */
  NAME_WORDS = 5,
  NAME_LENGTH = 6,
  NAME_HASH = 7,
  WORDS = 8,
}

export interface Paths {
  readonly who: Int32Array
  readonly name: Int32Array
  find(view: DataView, limit: number, dir: number, path: number, length: number, follow: number): number
  parent(view: DataView, limit: number, dir: number, path: number, length: number): number
  namedIn(ino: number): number
  bucketOf(ino: number): number
  may(ino: number, mode: number, want: number): boolean
}

/** Once in each Worker. An engine then takes the tables for what they are, constants, and puts their address into the code. */
export function makePaths(w: Int32Array): Paths {
  const { HEAD, BUCKETS, INODES, DENTRIES, BUCKET_MASK, DENTRIES_END } = placesOf()
  const who = new Int32Array(Who.WORDS)
  const name = new Int32Array(Of.LONGEST_NAME)
  const kept = new Int32Array(Entry.WORDS << ENTRY_BITS)
  /** Paths at the very end of memory, and the targets of links, one piece per depth. */
  const own = new Uint8Array((LONGEST + SLACK) * (DEEPEST + 1))
  const ownView = new DataView(own.buffer)
  const fence = new Int32Array(new SharedArrayBuffer(4))
  const bytes = new Uint8Array(w.buffer)
  const pair = new Int32Array(2)
  const pairFloat = new Float64Array(pair.buffer)
  return { who, name, find, parent, namedIn, bucketOf, may }

  /**
   * The inode of the path at `path` in `view`, -errno, or `NOT_HERE`. The path is inside the memory, which ends at
   * `limit`, and not empty. `follow` is 1 or 0.
   */
  function find(view: DataView, limit: number, dir: number, path: number, length: number, follow: number): number {
    if (length > LONGEST_KEPT || path + 4 > limit) return lookup(view, limit, dir, path, length, follow)
    // The last four bytes, which may overlap with those before. A shorter path fits in one word.
    const last = length < 4 ? path : path + length - 4
    const tail = length < 4 ? view.getInt32(path, true) & low(length) : view.getInt32(last, true)
    let hash = tail ^ length
    let other = dir
    let next = path
    for (const pairs = last - 4; next < pairs; next += 8) {
      hash = Math.imul(hash ^ view.getInt32(next, true), PRIME) ^ (hash >>> 15)
      other = Math.imul(other ^ view.getInt32(next + 4, true), PRIME_2) ^ (other >>> 13)
    }
    if (next < last) hash = Math.imul(hash ^ view.getInt32(next, true), PRIME) ^ (hash >>> 15)
    hash = Math.imul(hash ^ other ^ (other >>> 15), PRIME_2)
    const entry = (hash >>> (32 - ENTRY_BITS)) * Entry.WORDS
    const shape = length | (HOLDS << follow)
    if (kept[entry + Entry.HASH] === hash && (kept[entry + Entry.SHAPE]! & shape) === shape && kept[entry + Entry.FROM] === dir && kept[entry + Entry.UID] === who[Who.UID] && kept[entry + Entry.GID] === who[Who.GID] && (kept[entry + Entry.SHAPE]! & (HOLDS - 1)) === length) {
      const ino = kept[entry + Entry.INO]!
      const moved = kept[entry + Entry.MOVED]!
      // Plain loads are enough: whoever has learned of a change also sees its version. A new name can only make an error wrong.
      if (w[HEAD + Head.MOVED] === moved && (ino > 0 || w[HEAD + Head.NAMES] === kept[entry + Entry.NAMES])) {
        let word = entry + Entry.PATH
        let from = path
        while (from < last && view.getInt32(from, true) === kept[word]) {
          from += 4
          word++
        }
        if (from >= last && kept[word] === tail) {
          who[Who.MOVED] = moved
          return ino
        }
      }
    }
    return learn(view, limit, dir, path, length, follow, entry, hash, last, tail)
  }

  function learn(view: DataView, limit: number, dir: number, path: number, length: number, follow: number, entry: number, hash: number, last: number, tail: number): number {
    // Read before the walk: a change after this makes the entry worthless, never wrong.
    const names = Atomics.load(w, HEAD + Head.NAMES)
    const ino = lookup(view, limit, dir, path, length, follow)
    if (((names | who[Who.MOVED]!) & 1) !== 0 || ino === NOT_HERE) return ino
    kept[entry + Entry.HASH] = hash
    kept[entry + Entry.FROM] = dir
    kept[entry + Entry.UID] = who[Who.UID]!
    kept[entry + Entry.GID] = who[Who.GID]!
    kept[entry + Entry.INO] = ino
    kept[entry + Entry.NAMES] = names
    kept[entry + Entry.MOVED] = who[Who.MOVED]!
    kept[entry + Entry.SHAPE] = length | (who[Who.ENDS_IN_LINK] !== 0 ? HOLDS << follow : HOLDS_FOR_BOTH)
    let word = entry + Entry.PATH
    for (let from = path; from < last; from += 4) kept[word++] = view.getInt32(from, true)
    kept[word] = tail
    return ino
  }

  /** One step per name. */
  function lookup(view: DataView, limit: number, dir: number, path: number, length: number, follow: number): number {
    if (path + length + SLACK <= limit) return settled(view, dir, path, path + length, follow !== 0)
    own.set(new Uint8Array(view.buffer, path, length))
    return settled(ownView, dir, 0, length, follow !== 0)
  }
  function settled(view: DataView, dir: number, at: number, end: number, follow: boolean): number {
    for (let tries = 0; tries < 64; tries++) {
      const before = Atomics.load(w, HEAD + Head.NAMES)
      who[Who.MOVED] = Atomics.load(w, HEAD + Head.MOVED)
      if ((before & 1) !== 0) continue
      who[Who.ENDS_IN_LINK] = 0
      who[Who.LINKS] = 0
      const ino = walk(view, dir, at, end, follow, 1)
      // The plain loads above must not move below the next one.
      Atomics.store(fence, 0, 0)
      if (Atomics.load(w, HEAD + Head.NAMES) === before) return ino
    }
    return NOT_HERE
  }

  function walk(view: DataView, dir: number, at: number, end: number, follow: boolean, depth: number): number {
    let word = view.getInt32(at, true)
    let ino = (word & 0xff) === SLASH ? Of.ROOT : dir
    let mode = w[INODES + ino * I.WORDS + I.MODE]!
    for (;;) {
      if (at >= end) return ino
      word = view.getInt32(at, true)
      while ((word & 0xff) === SLASH) {
        if (++at === end) return mode >>> 16 === FileType.DIR ? ino : -Errno.NOTDIR
        word = view.getInt32(at, true)
      }
      if (mode >>> 16 !== FileType.DIR) return -Errno.NOTDIR
      if ((mode & SEARCH_BY_ALL) !== SEARCH_BY_ALL && !may(ino, mode, 1)) return -Errno.ACCES

      // The name, four bytes a step, with its hash.
      const from = at
      let hash = 0
      let count = 0
      let stop = 0
      for (; ; word = view.getInt32(at, true)) {
        const left = end - at
        if (left < 4) word = (word & low(left)) | (SLASH << (left << 3))
        const other = word ^ SLASHES
        stop = (other - LOWEST_BITS) & ~other & HIGHEST_BITS
        if (stop !== 0) break
        const mixed = Math.imul(hash ^ word, PRIME)
        hash = mixed ^ (mixed >>> 15)
        if (count < Of.LONGEST_NAME) name[count++] = word
        at += 4
      }
      const rest = (31 - Math.clz32(stop & -stop)) >> 3
      if (rest !== 0) {
        word &= low(rest)
        const mixed = Math.imul(hash ^ word, PRIME)
        hash = mixed ^ (mixed >>> 15)
        if (count < Of.LONGEST_NAME) name[count++] = word
        at += rest
      }
      const length = at - from
      if (length <= 2 && (word === DOT || word === DOT_DOT)) {
        if (word === DOT) continue
        ino = w[INODES + ino * I.WORDS + I.PARENT]!
        mode = w[INODES + ino * I.WORDS + I.MODE]!
        continue
      }
      if (length > Of.LONGEST_NAME) return -Errno.NAMETOOLONG
      who[Who.NAME_HASH] = hash ^ length
      who[Who.NAME_LENGTH] = length
      who[Who.NAME_WORDS] = count
      const child = namedIn(ino)
      if (child === 0) return -Errno.NOENT
      const childMode = w[INODES + child * I.WORDS + I.MODE]!
      if (childMode >>> 16 !== FileType.LINK) {
        ino = child
        mode = childMode
        continue
      }
      if (at === end && depth === 1) who[Who.ENDS_IN_LINK] = 1
      if (!follow && at === end) return child
      ino = throughLink(ino, child, depth)
      if (ino < 0) return ino
      mode = w[INODES + ino * I.WORDS + I.MODE]!
    }
  }

  /**
   * The directory of the last name of a path, which goes to `name`, or `NOT_HERE`. Only for a name that a new file can
   * have and that fits into its entry. Whether the caller may add one there is not looked at.
   */
  function parent(view: DataView, limit: number, dir: number, path: number, length: number): number {
    const end = path + length
    let from = end
    while (from > path && view.getUint8(from - 1) !== SLASH) from--
    const own = end - from
    const count = (own + 3) >> 2
    if (own === 0 || count > Of.INLINE_NAME_WORDS || from + count * 4 > limit) return NOT_HERE
    let hash = 0
    let word = 0
    let ino = dir
    if (from === path) who[Who.MOVED] = Atomics.load(w, HEAD + Head.MOVED)
    else ino = from === path + 1 ? find(view, limit, dir, path, 1, 1) : find(view, limit, dir, path, from - path - 1, 1)
    if (ino < 0 || w[INODES + ino * I.WORDS + I.MODE]! >>> 16 !== FileType.DIR) return NOT_HERE
    for (let i = 0; i < count; i++) {
      word = view.getInt32(from + i * 4, true)
      if (i === count - 1 && (own & 3) !== 0) word &= low(own & 3)
      name[i] = word
      const mixed = Math.imul(hash ^ word, PRIME)
      hash = mixed ^ (mixed >>> 15)
    }
    if (own <= 2 && (word === DOT || word === DOT_DOT)) return NOT_HERE
    who[Who.NAME_WORDS] = count
    who[Who.NAME_LENGTH] = own
    who[Who.NAME_HASH] = hash ^ own
    return ino
  }
  /** Where the chain begins that the name in `name` belongs to, in directory `ino`. */
  function bucketOf(ino: number): number {
    const spread = Math.imul(who[Who.NAME_HASH]! ^ Math.imul(ino, PRIME), PRIME_2)
    return BUCKETS + ((spread ^ (spread >>> 15)) & BUCKET_MASK)
  }

  /** The inode that has the name in `name` in directory `ino`, or 0. */
  function namedIn(ino: number): number {
    const hash = who[Who.NAME_HASH]!
    const length = who[Who.NAME_LENGTH]!
    const count = who[Who.NAME_WORDS]!
    let d = w[bucketOf(ino)]!
    // During a change a chain can lead anywhere, also in a circle.
    for (let steps = 0; d > 0 && d < DENTRIES_END && steps < DENTRIES_END; steps++) {
      const r = DENTRIES + d * D.WORDS
      if (w[r + D.HASH] === hash && w[r + D.PARENT] === ino && (w[r + D.LENGTH]! & Of.NAME_LENGTH) === length && isName(r, count)) return w[r + D.CHILD]!
      d = w[r + D.BUCKET_NEXT]!
    }
    return 0
  }
  function isName(r: number, count: number): boolean {
    if (count > Of.INLINE_NAME_WORDS) return isLongName(r, count)
    for (let i = 0; i < count; i++) if (w[r + D.NAME + i] !== name[i]) return false
    return true
  }
  function isLongName(r: number, count: number): boolean {
    let slot = w[r + D.NAME]!
    for (let i = 0; i < count; i++) {
      const within = i % Of.OVERFLOW_WORDS
      if (i > 0 && within === 0) slot = w[DENTRIES + slot * D.WORDS + O.NEXT]!
      if (w[DENTRIES + slot * D.WORDS + O.NAME + within] !== name[i]) return false
    }
    return true
  }

  /** `want` has bits as in a mode's last digit. */
  function may(ino: number, mode: number, want: number): boolean {
    const uid = who[Who.UID]!
    if (uid === 0) return true
    const r = INODES + ino * I.WORDS
    const shift = w[r + I.UID] === uid ? 6 : w[r + I.GID] === who[Who.GID] ? 3 : 0
    return ((mode >> shift) & want) === want
  }

  function throughLink(dir: number, link: number, depth: number): number {
    if (depth > DEEPEST || ++who[Who.LINKS]! > LINKS_MAX) return NOT_HERE
    const r = INODES + link * I.WORDS
    const page = w[r + I.DIRECT]!
    const size = sizeOf(r)
    // The target may be on disk only, and an empty one does not exist.
    if (page <= 0 || !(size > 0 && size < Of.PAGE)) return NOT_HERE
    const to = depth * (LONGEST + SLACK)
    const from = (HEAD + w[HEAD + Head.PAGE_AT]! + page * Of.PAGE_WORDS) * 4
    for (let i = 0; i < size; i++) own[to + i] = bytes[from + i]!
    return walk(ownView, dir, to, to + size, true, depth + 1)
  }
  function sizeOf(r: number): number {
    pair[0] = w[r + I.SIZE]!
    pair[1] = w[r + I.SIZE + 1]!
    return pairFloat[0]!
  }
}
