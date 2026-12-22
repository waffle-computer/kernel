/**
 * Path lookup straight from a program's memory: four bytes at a time, without a string. A Worker remembers whole paths
 * with their answers. Anything it has not seen goes name by name through the shared tables.
 */
import { DentryField as D, Head, InodeField as I, OverflowField as O } from "../../files/src/shared/layout.ts"
import { Errno, FileType } from "../../files/src/store.ts"
import { At, Of } from "./at.ts"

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
const LOOP_MAX = 40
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

export class Paths {
  /** For whom. */
  uid = 0
  gid = 0
  /** The last answer is right for as long as `Head.MOVED` is this. */
  moved = 0
  private readonly kept = new Int32Array(Entry.WORDS << ENTRY_BITS)
  /** Paths at the very end of memory, and the targets of links, one piece per depth. */
  private readonly own = new Uint8Array((LONGEST + SLACK) * (LOOP_MAX + 2))
  private readonly ownView = new DataView(this.own.buffer)
  readonly name = new Int32Array(Of.LONGEST_NAME)
  /** Of the name that `parent` read into `name`. */
  nameWords = 0
  nameLength = 0
  nameHash = 0
  private readonly fence = new Int32Array(new SharedArrayBuffer(4))
  private readonly bytes: Uint8Array
  private links = 0
  private endsInLink = false

  constructor(private readonly w: Int32Array) {
    this.bytes = new Uint8Array(w.buffer)
  }

  /**
   * The inode of the path at `path` in `view`, -errno, or `NOT_HERE`. The path is inside the memory, which ends at
   * `limit`, and not empty. `follow` is 1 or 0.
   */
  find(view: DataView, limit: number, dir: number, path: number, length: number, follow: number): number {
    if (length > LONGEST_KEPT || path + 4 > limit) return this.lookup(view, limit, dir, path, length, follow)
    const { kept, w } = this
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
    if (kept[entry + Entry.HASH] === hash && (kept[entry + Entry.SHAPE]! & shape) === shape && kept[entry + Entry.FROM] === dir && kept[entry + Entry.UID] === this.uid && kept[entry + Entry.GID] === this.gid && (kept[entry + Entry.SHAPE]! & (HOLDS - 1)) === length) {
      const ino = kept[entry + Entry.INO]!
      const moved = kept[entry + Entry.MOVED]!
      // Plain loads are enough: whoever has learned of a change also sees its version. A new name can only make an error wrong.
      if (w[At.HEAD + Head.MOVED] === moved && (ino > 0 || w[At.HEAD + Head.NAMES] === kept[entry + Entry.NAMES])) {
        let word = entry + Entry.PATH
        let from = path
        while (from < last && view.getInt32(from, true) === kept[word]) {
          from += 4
          word++
        }
        if (from >= last && kept[word] === tail) {
          this.moved = moved
          return ino
        }
      }
    }
    return this.learn(view, limit, dir, path, length, follow, entry, hash, last, tail)
  }

  private learn(view: DataView, limit: number, dir: number, path: number, length: number, follow: number, entry: number, hash: number, last: number, tail: number): number {
    const { kept, w } = this
    // Read before the walk: a change after this makes the entry worthless, never wrong.
    const names = Atomics.load(w, At.HEAD + Head.NAMES)
    const ino = this.lookup(view, limit, dir, path, length, follow)
    if (((names | this.moved) & 1) !== 0 || ino === NOT_HERE) return ino
    kept[entry + Entry.HASH] = hash
    kept[entry + Entry.FROM] = dir
    kept[entry + Entry.UID] = this.uid
    kept[entry + Entry.GID] = this.gid
    kept[entry + Entry.INO] = ino
    kept[entry + Entry.NAMES] = names
    kept[entry + Entry.MOVED] = this.moved
    kept[entry + Entry.SHAPE] = length | (this.endsInLink ? HOLDS << follow : HOLDS_FOR_BOTH)
    let word = entry + Entry.PATH
    for (let from = path; from < last; from += 4) kept[word++] = view.getInt32(from, true)
    kept[word] = tail
    return ino
  }

  /** One step per name. */
  private lookup(view: DataView, limit: number, dir: number, path: number, length: number, follow: number): number {
    if (path + length + SLACK <= limit) return this.settled(view, dir, path, path + length, follow !== 0)
    this.own.set(new Uint8Array(view.buffer, path, length))
    return this.settled(this.ownView, dir, 0, length, follow !== 0)
  }
  private settled(view: DataView, dir: number, at: number, end: number, follow: boolean): number {
    const { w } = this
    for (let tries = 0; tries < 64; tries++) {
      const before = Atomics.load(w, At.HEAD + Head.NAMES)
      this.moved = Atomics.load(w, At.HEAD + Head.MOVED)
      if ((before & 1) !== 0) continue
      this.links = 0
      this.endsInLink = false
      const ino = this.walk(view, dir, at, end, follow, 1)
      // The plain loads above must not move below the next one.
      Atomics.store(this.fence, 0, 0)
      if (Atomics.load(w, At.HEAD + Head.NAMES) === before) return ino
    }
    return NOT_HERE
  }

  private walk(view: DataView, dir: number, at: number, end: number, follow: boolean, depth: number): number {
    const { w, name } = this
    let word = view.getInt32(at, true)
    let ino = (word & 0xff) === SLASH ? Of.ROOT : dir
    let mode = w[At.INODES + ino * I.WORDS + I.MODE]!
    for (;;) {
      if (at >= end) return ino
      word = view.getInt32(at, true)
      while ((word & 0xff) === SLASH) {
        if (++at === end) return mode >>> 16 === FileType.DIR ? ino : -Errno.NOTDIR
        word = view.getInt32(at, true)
      }
      if (mode >>> 16 !== FileType.DIR) return -Errno.NOTDIR
      if ((mode & SEARCH_BY_ALL) !== SEARCH_BY_ALL && !this.may(ino, mode, 1)) return -Errno.ACCES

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
        ino = w[At.INODES + ino * I.WORDS + I.PARENT]!
        mode = w[At.INODES + ino * I.WORDS + I.MODE]!
        continue
      }
      if (length > Of.LONGEST_NAME) return -Errno.NAMETOOLONG
      const child = this.child(ino, hash ^ length, length, count)
      if (child === 0) return -Errno.NOENT
      const childMode = w[At.INODES + child * I.WORDS + I.MODE]!
      if (childMode >>> 16 !== FileType.LINK) {
        ino = child
        mode = childMode
        continue
      }
      if (at === end && depth === 1) this.endsInLink = true
      if (!follow && at === end) return child
      ino = this.throughLink(ino, child, depth)
      if (ino < 0) return ino
      mode = w[At.INODES + ino * I.WORDS + I.MODE]!
    }
  }

  /**
   * The directory of the last name of a path, which goes to `name`, or `NOT_HERE`. Only for a name that a new file can
   * have and that fits into its entry. Whether the caller may add one there is not looked at.
   */
  parent(view: DataView, limit: number, dir: number, path: number, length: number): number {
    const { w, name } = this
    const end = path + length
    let from = end
    while (from > path && view.getUint8(from - 1) !== SLASH) from--
    const own = end - from
    const count = (own + 3) >> 2
    if (own === 0 || count > Of.INLINE_NAME_WORDS || from + count * 4 > limit) return NOT_HERE
    let hash = 0
    let word = 0
    let ino = dir
    if (from === path) this.moved = Atomics.load(w, At.HEAD + Head.MOVED)
    else ino = from === path + 1 ? this.find(view, limit, dir, path, 1, 1) : this.find(view, limit, dir, path, from - path - 1, 1)
    if (ino < 0 || w[At.INODES + ino * I.WORDS + I.MODE]! >>> 16 !== FileType.DIR) return NOT_HERE
    for (let i = 0; i < count; i++) {
      word = view.getInt32(from + i * 4, true)
      if (i === count - 1 && (own & 3) !== 0) word &= low(own & 3)
      name[i] = word
      const mixed = Math.imul(hash ^ word, PRIME)
      hash = mixed ^ (mixed >>> 15)
    }
    if (own <= 2 && (word === DOT || word === DOT_DOT)) return NOT_HERE
    this.nameWords = count
    this.nameLength = own
    this.nameHash = hash ^ own
    return ino
  }
  /** What that name is called in directory `ino`, or 0. */
  namedIn(ino: number): number {
    return this.child(ino, this.nameHash, this.nameLength, this.nameWords)
  }
  /** Where the chain begins that it belongs to. */
  bucketOf(ino: number, hash = this.nameHash): number {
    const spread = Math.imul(hash ^ Math.imul(ino, PRIME), PRIME_2)
    return At.BUCKETS + ((spread ^ (spread >>> 15)) & Of.BUCKET_MASK)
  }

  /** What `name` is called in directory `ino`, or 0. */
  private child(ino: number, hash: number, length: number, count: number): number {
    const { w } = this
    let d = w[this.bucketOf(ino, hash)]!
    // During a change a chain can lead anywhere, also in a circle.
    for (let steps = 0; d > 0 && d < Of.DENTRIES && steps < Of.DENTRIES; steps++) {
      const r = At.DENTRIES + d * D.WORDS
      if (w[r + D.HASH] === hash && w[r + D.PARENT] === ino && (w[r + D.LENGTH]! & Of.NAME_LENGTH) === length && this.isName(r, count)) return w[r + D.CHILD]!
      d = w[r + D.BUCKET_NEXT]!
    }
    return 0
  }
  private isName(r: number, count: number): boolean {
    const { w, name } = this
    if (count > Of.INLINE_NAME_WORDS) return this.isLongName(r, count)
    for (let i = 0; i < count; i++) if (w[r + D.NAME + i] !== name[i]) return false
    return true
  }
  private isLongName(r: number, count: number): boolean {
    const { w, name } = this
    let slot = w[r + D.NAME]!
    for (let i = 0; i < count; i++) {
      const within = i % Of.OVERFLOW_WORDS
      if (i > 0 && within === 0) slot = w[At.DENTRIES + slot * D.WORDS + O.NEXT]!
      if (w[At.DENTRIES + slot * D.WORDS + O.NAME + within] !== name[i]) return false
    }
    return true
  }

  /** `want` has bits as in a mode's last digit. */
  may(ino: number, mode: number, want: number): boolean {
    const { w, uid } = this
    if (uid === 0) return true
    const r = At.INODES + ino * I.WORDS
    const shift = w[r + I.UID] === uid ? 6 : w[r + I.GID] === this.gid ? 3 : 0
    return ((mode >> shift) & want) === want
  }

  private throughLink(dir: number, link: number, depth: number): number {
    if (++this.links > LOOP_MAX) return -Errno.LOOP
    const { w, own } = this
    const r = At.INODES + link * I.WORDS
    const page = w[r + I.DIRECT]!
    const size = this.sizeOf(r)
    // The target may be on disk only, and an empty one does not exist.
    if (page <= 0 || !(size > 0 && size < Of.PAGE)) return NOT_HERE
    const to = depth * (LONGEST + SLACK)
    const from = (At.HEAD + w[At.HEAD + Head.PAGE_AT]! + page * Of.PAGE_WORDS) * 4
    for (let i = 0; i < size; i++) own[to + i] = this.bytes[from + i]!
    return this.walk(this.ownView, dir, to, to + size, true, depth + 1)
  }
  private readonly pair = new Int32Array(2)
  private readonly pairFloat = new Float64Array(this.pair.buffer)
  private sizeOf(r: number): number {
    this.pair[0] = this.w[r + I.SIZE]!
    this.pair[1] = this.w[r + I.SIZE + 1]!
    return this.pairFloat[0]!
  }
}
