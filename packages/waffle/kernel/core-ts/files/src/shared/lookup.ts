/**
 * The only path lookup. It reads a path straight from a program's memory, four bytes at a time and without a string, and
 * a Worker remembers whole paths with their answers. What it has not seen goes name by name through the shared tables.
 * It takes no lock, and it can run inside a change as long as that has not begun with the names.
 */
import { Errno, FileType, OpenFlag, ROOT_INO } from "../store.ts"
import type { ComputedFiles } from "./computed.ts"
import {
  COMPUTED, DentryField as D, Head, INLINE_NAME_WORDS, InodeField as I, type Layout, LONGEST_NAME, LONGEST_PATH, ModeFlag, MOST_LINK_TEXT, NAME_LENGTH, ON_DISK, OVERFLOW_WORDS,
  OverflowField as O, PAGE,
} from "./layout.ts"
import { hashOf, Mix } from "./name-hash.ts"

/** Instead of an answer: only the disk knows the names of the directory in `Who.ABSENT`. Never an errno. */
export const NAMELESS = -100_002
/** Nobody has this name, in a directory where that is not the last word: see `ModeFlag`. Never an errno. */
export const UNKNOWN = -100_003
/** The path has led to a directory that is no part of the tables, and goes on as `Lookup.outside` says. Never an errno. */
export const OUTSIDE = -100_006
/** In `Outside.from`: the path came to the directory from outside of it. */
export const FROM_ELSEWHERE = -1

const SLASH = 47
const SLASHES = 0x2f2f2f2f
const LOWEST_BITS = 0x01010101
const HIGHEST_BITS = 0x80808080
const DOT = 0x2e
const DOT_DOT = 0x2e2e
/** Bytes of a path that is not in a program's memory, or of what a link says. */
const LONGEST = 4096
/** So many links in one path are followed, whether one leads to the next or they lie side by side. */
const LINKS_MAX = 40
/** Four bytes are read at once, so a path needs this much memory behind it. */
const SLACK = 8
/** Where the memory of `Lookup.text` ends. */
export const TEXT_LIMIT = LONGEST + SLACK
const SEARCH_BY_ALL = 0o111
/** Without an answer so often, a lookup takes the lock. */
const TRIES = 64
/** Permission bits of one of owner, group and others. */
export enum May {
  /** To look up names in a directory, or to start a program. */
  SEARCH = 1,
  WRITE = 2,
  READ = 4,
}
/** What the last name of a path is. */
export enum Last {
  /** There is none, as in `/`. */
  NONE = 0,
  DOT = 1,
  DOT_DOT = 2,
  NAME = 3,
}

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
  /** A `Last`. */
  LAST = 8,
  /** 1 when a slash follows the last name, which asks for a directory. */
  SLASH_BEHIND = 9,
  /** The directory that made the answer `NAMELESS`. */
  ABSENT = 10,
  /** How much text the links on the way had. */
  LINKED = 11,
  /** 1 when the answer did not come from the tables alone. Nothing says when it is no longer right, so nobody may keep it. */
  FLEETING = 12,
  /** The process that `/proc/self` stands for, or -1. */
  SELF = 13,
  WORDS = 14,
}

/** Where the last path went that the tables could not follow to its end. */
export interface Outside {
  /** The inode of the directory where it left them, or 0 when nobody has written here since it was cleared. */
  directory: number
  /** The row of the open file in that directory where the path began, or `FROM_ELSEWHERE`. */
  from: number
  /** What is left of the path, one character for each byte. Links on the way are in it as far as they were followed. */
  rest: string
}
/** What a lookup needs beside the tables. */
export interface Around {
  /** For a lookup that others disturb again and again. */
  lock(): void
  unlock(): void
  /** Asked for only where a directory says that there are such files. */
  computed(): ComputedFiles
  /** Why the name in `Lookup.name` is missing, in a directory where it may still come. */
  unknown(directory: number): number
}

/**
 * Where a path is: `length` bytes from `path` on in `view`, whose memory ends at `limit`. It is not empty. It is read more
 * than once, and what was found is remembered for these bytes, so nobody may change them meanwhile, see `take`.
 */
export interface Lookup {
  readonly who: Int32Array
  /** The last name of a path, as words. What is left of the last one is zero. */
  readonly name: Int32Array
  /** For paths that are strings: where `put` leaves them, at 0, until the next one or the next `readLink` into it. */
  readonly text: DataView
  /** What `OUTSIDE` means. */
  readonly outside: Outside
  /** Its length, or -errno. */
  put(path: string): number
  /** Copies a path out of a memory that others may change at any moment. The copy begins at 0, ends at `TEXT_LIMIT` and lasts until the next one. */
  take(view: DataView, path: number, length: number): DataView
  /** The inode, -errno or `NAMELESS`. `follow` is 1 or 0. */
  find(view: DataView, limit: number, dir: number, path: number, length: number, follow: number): number
  /** The directory of the last name, -errno or `NAMELESS`. The name goes to `name` and what it is to `who`. It may be a computed one. */
  parent(view: DataView, limit: number, dir: number, path: number, length: number): number
  /** The slot of `name` in this directory, 0 when there is none, or `NAMELESS`. Not for a computed one. */
  entry(directory: number): number
  /** Why `entry` found none. */
  missing(directory: number): number
  /** Names in this directory are not in the tables. */
  isComputed(directory: number): boolean
  /** The same, and a path does not go on here. */
  isOutside(ino: number): boolean
  /** The file that `name` stands for in such a directory, or -errno. */
  computedLeaf(directory: number, follow: boolean): number
  /** From the start of the store on. */
  bucketOf(directory: number, hash: number): number
  /** What `..` means in a directory. */
  above(directory: number): number
  /** What a link says goes to `text`. Its length, or 0. */
  readLink(ino: number): number
  /** `want` are bits of `May`. */
  may(ino: number, mode: number, want: number): boolean
  /** 0, or why this user cannot open `ino` with these flags. */
  refusal(ino: number, flags: number): number
}

/** Once in each Worker. An engine then takes the tables for what they are, constants, and puts their address into the code. */
export function makeLookup(w: Int32Array, layout: Layout, around: Around): Lookup {
  const HEAD = layout.base
  const BUCKETS = layout.buckets
  const INODES = HEAD + layout.inode
  const DENTRIES = HEAD + layout.dentry
  const BUCKET_MASK = layout.bucketMask
  const DENTRIES_END = layout.dentries
  const who = new Int32Array(Who.WORDS)
  const name = new Int32Array(LONGEST_NAME)
  const nameBytes = new Uint8Array(name.buffer)
  const kept = new Int32Array(Entry.WORDS << ENTRY_BITS)
  const text = new DataView(new ArrayBuffer(TEXT_LIMIT))
  /** Apart from `text`, which the links on the way of this very path use. */
  const taken = new DataView(new ArrayBuffer(TEXT_LIMIT))
  /** One for each link that leads to the next. */
  const targets = [text]
  const fence = new Int32Array(new SharedArrayBuffer(4))
  const pair = new Int32Array(2)
  const pairFloat = new Float64Array(pair.buffer)
  const outside: Outside = { directory: 0, from: FROM_ELSEWHERE, rest: "" }
  who[Who.SELF] = -1
  return { who, name, text, outside, put, take, find, parent, entry, missing, isComputed, isOutside, computedLeaf, bucketOf, above, readLink: (ino) => readLink(ino, text), may, refusal }

  function put(path: string): number {
    return putInto(text, path)
  }
  function putInto(to: DataView, path: string): number {
    const { length } = path
    if (length > LONGEST_PATH) return -Errno.NAMETOOLONG
    for (let i = 0; i < length; i++) to.setUint8(i, path.charCodeAt(i))
    return length || -Errno.NOENT
  }

  function take(view: DataView, path: number, length: number): DataView {
    let at = 0
    for (; at + 4 <= length; at += 4) taken.setInt32(at, view.getInt32(path + at, true), true)
    for (; at < length; at++) taken.setUint8(at, view.getUint8(path + at))
    return taken
  }

  function find(view: DataView, limit: number, dir: number, path: number, length: number, follow: number): number {
    if (length > LONGEST_KEPT || path + 4 > limit) return lookup(view, limit, dir, path, length, follow)
    // The last four bytes, which may overlap with those before. A shorter path fits in one word.
    const last = length < 4 ? path : path + length - 4
    const tail = length < 4 ? view.getInt32(path, true) & low(length) : view.getInt32(last, true)
    let hash = tail ^ length
    let other = dir
    let next = path
    for (const pairs = last - 4; next < pairs; next += 8) {
      hash = Math.imul(hash ^ view.getInt32(next, true), Mix.WORD) ^ (hash >>> 15)
      other = Math.imul(other ^ view.getInt32(next + 4, true), Mix.BUCKET) ^ (other >>> 13)
    }
    if (next < last) hash = Math.imul(hash ^ view.getInt32(next, true), Mix.WORD) ^ (hash >>> 15)
    hash = Math.imul(hash ^ other ^ (other >>> 15), Mix.BUCKET)
    const slot = (hash >>> (32 - ENTRY_BITS)) * Entry.WORDS
    const shape = length | (HOLDS << follow)
    if (kept[slot + Entry.HASH] === hash && (kept[slot + Entry.SHAPE]! & shape) === shape && kept[slot + Entry.FROM] === dir && kept[slot + Entry.UID] === who[Who.UID] && kept[slot + Entry.GID] === who[Who.GID] && (kept[slot + Entry.SHAPE]! & (HOLDS - 1)) === length) {
      const ino = kept[slot + Entry.INO]!
      const moved = kept[slot + Entry.MOVED]!
      // Plain loads are enough: whoever has learned of a change also sees its version. A new name can only make an error wrong.
      if (w[HEAD + Head.MOVED] === moved && (ino > 0 || w[HEAD + Head.NAMES] === kept[slot + Entry.NAMES])) {
        let word = slot + Entry.PATH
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
    return learn(view, limit, dir, path, length, follow, slot, hash, last, tail)
  }

  function learn(view: DataView, limit: number, dir: number, path: number, length: number, follow: number, slot: number, hash: number, last: number, tail: number): number {
    // Read before the walk: a change after this makes the entry worthless, never wrong.
    const names = Atomics.load(w, HEAD + Head.NAMES)
    const ino = lookup(view, limit, dir, path, length, follow)
    if (((names | who[Who.MOVED]!) & 1) !== 0 || ino === NAMELESS || who[Who.FLEETING] !== 0) return ino
    kept[slot + Entry.HASH] = hash
    kept[slot + Entry.FROM] = dir
    kept[slot + Entry.UID] = who[Who.UID]!
    kept[slot + Entry.GID] = who[Who.GID]!
    kept[slot + Entry.INO] = ino
    kept[slot + Entry.NAMES] = names
    kept[slot + Entry.MOVED] = who[Who.MOVED]!
    kept[slot + Entry.SHAPE] = length | (who[Who.ENDS_IN_LINK] !== 0 ? HOLDS << follow : HOLDS_FOR_BOTH)
    let word = slot + Entry.PATH
    for (let from = path; from < last; from += 4) kept[word++] = view.getInt32(from, true)
    kept[word] = tail
    return ino
  }

  /** One step per name. */
  function lookup(view: DataView, limit: number, dir: number, path: number, length: number, follow: number): number {
    if (path + length + SLACK <= limit) return settled(view, dir, path, path + length, follow !== 0)
    copy(view, path, length)
    return settled(text, dir, 0, length, follow !== 0)
  }
  /** A path at the very end of memory. */
  function copy(view: DataView, path: number, length: number): void {
    for (let i = 0; i < length; i++) text.setUint8(i, view.getUint8(path + i))
  }
  function settled(view: DataView, dir: number, at: number, end: number, follow: boolean): number {
    for (let tries = 0; tries < TRIES; tries++) {
      const before = Atomics.load(w, HEAD + Head.NAMES)
      if ((before & 1) !== 0) continue
      const ino = begin(view, dir, at, end, follow)
      // The plain loads above must not move below the next one.
      Atomics.store(fence, 0, 0)
      if (Atomics.load(w, HEAD + Head.NAMES) === before) return ino
    }
    around.lock()
    const ino = begin(view, dir, at, end, follow)
    around.unlock()
    return ino
  }
  function begin(view: DataView, dir: number, at: number, end: number, follow: boolean): number {
    who[Who.MOVED] = Atomics.load(w, HEAD + Head.MOVED)
    who[Who.ENDS_IN_LINK] = 0
    who[Who.LINKS] = 0
    who[Who.LINKED] = 0
    who[Who.FLEETING] = 0
    return walk(view, dir, at, end, follow, 1)
  }

  function walk(view: DataView, dir: number, at: number, end: number, follow: boolean, depth: number): number {
    let word = view.getInt32(at, true)
    const isAbsolute = (word & 0xff) === SLASH
    if (dir >= COMPUTED && !isAbsolute) return walkComputed(view, dir, at, end, follow, depth)
    const start = at
    let ino = isAbsolute ? ROOT_INO : dir
    let mode = w[INODES + ino * I.WORDS + I.MODE]!
    for (;;) {
      if ((mode & ModeFlag.OUTSIDE) !== 0) return leave(view, ino, at, end, at === start)
      if (at >= end) return ino
      word = view.getInt32(at, true)
      while ((word & 0xff) === SLASH) {
        if (++at === end) return mode >>> 16 === FileType.DIR ? ino : -Errno.NOTDIR
        word = view.getInt32(at, true)
      }
      if (mode >>> 16 !== FileType.DIR) return -Errno.NOTDIR
      if ((mode & SEARCH_BY_ALL) !== SEARCH_BY_ALL && !may(ino, mode, May.SEARCH)) return -Errno.ACCES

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
        const mixed = Math.imul(hash ^ word, Mix.WORD)
        hash = mixed ^ (mixed >>> 15)
        if (count < LONGEST_NAME) name[count++] = word
        at += 4
      }
      const rest = (31 - Math.clz32(stop & -stop)) >> 3
      if (rest !== 0) {
        word &= low(rest)
        const mixed = Math.imul(hash ^ word, Mix.WORD)
        hash = mixed ^ (mixed >>> 15)
        if (count < LONGEST_NAME) name[count++] = word
        at += rest
      }
      const length = at - from
      if (length <= 2 && (word === DOT || word === DOT_DOT)) {
        if (word === DOT) continue
        ino = above(ino)
        mode = w[INODES + ino * I.WORDS + I.MODE]!
        continue
      }
      if (length > LONGEST_NAME) return -Errno.NAMETOOLONG
      who[Who.NAME_HASH] = hash ^ length
      who[Who.NAME_LENGTH] = length
      who[Who.NAME_WORDS] = count
      const d = entry(ino)
      if (d < 0) return d
      if (d === 0) return (mode & ModeFlag.NAMES_COMPUTED) !== 0 ? walkComputed(view, ino, from, end, follow, depth) : missing(ino)
      const child = w[DENTRIES + d * D.WORDS + D.CHILD]!
      const childMode = w[INODES + child * I.WORDS + I.MODE]!
      if (childMode >>> 16 !== FileType.LINK) {
        ino = child
        mode = childMode
        continue
      }
      if (at === end && depth === 1) who[Who.ENDS_IN_LINK] = 1
      if (!follow && at === end) return child
      ino = throughLink(ino, child, depth)
      if (ino < 0) return withRest(ino, view, at, end)
      if (ino >= COMPUTED) return walkComputed(view, ino, at, end, follow, depth)
      mode = w[INODES + ino * I.WORDS + I.MODE]!
    }
  }

  function isOutside(ino: number): boolean {
    return ino > 0 && ino < COMPUTED && (w[INODES + ino * I.WORDS + I.MODE]! & ModeFlag.OUTSIDE) !== 0
  }
  /** The path begins there when somebody has a directory open that is further in. Whoever said so has noted which, in `outside.from`. */
  function leave(view: DataView, directory: number, at: number, end: number, beginsThere: boolean): number {
    who[Who.FLEETING] = 1
    outside.directory = directory
    outside.rest = textOf(view, at, end)
    if (!beginsThere) outside.from = FROM_ELSEWHERE
    return OUTSIDE
  }
  /** What a link says has led there, and behind the link the path has more. */
  function withRest(result: number, view: DataView, at: number, end: number): number {
    if (result === OUTSIDE) outside.rest += textOf(view, at, end)
    return result
  }
  function textOf(view: DataView, at: number, end: number): string {
    let read = ""
    for (let i = at; i < end; i++) read += String.fromCharCode(view.getUint8(i))
    return read
  }

  function missing(directory: number): number {
    if ((w[INODES + directory * I.WORDS + I.MODE]! & ModeFlag.NAMES_COME) === 0) return -Errno.NOENT
    who[Who.FLEETING] = 1
    return around.unknown(directory)
  }

  function isComputed(directory: number): boolean {
    return directory >= COMPUTED || (w[INODES + directory * I.WORDS + I.MODE]! & ModeFlag.NAMES_COMPUTED) !== 0
  }
  function isDirectory(ino: number): boolean {
    return (ino >= COMPUTED ? around.computed().typeOf(ino) : w[INODES + ino * I.WORDS + I.MODE]! >>> 16) === FileType.DIR
  }
  function maySearch(directory: number): boolean {
    if (directory >= COMPUTED) return who[Who.UID] === 0 || around.computed().maySearch(directory)
    return may(directory, w[INODES + directory * I.WORDS + I.MODE]!, May.SEARCH)
  }
  /** The rest of a path from a computed directory on, with a string per name. It may lead out again. */
  function walkComputed(view: DataView, directory: number, from: number, end: number, follow: boolean, depth: number): number {
    who[Who.FLEETING] = 1
    let ino = directory
    for (let at = from; at < end; ) {
      if (view.getUint8(at) === SLASH) {
        at++
        continue
      }
      if (!isDirectory(ino)) return -Errno.NOTDIR
      if (!isComputed(ino)) return walk(view, ino, at, end, follow, depth)
      let next = at + 1
      while (next < end && view.getUint8(next) !== SLASH) next++
      ino = stepComputed(ino, new Uint8Array(view.buffer, view.byteOffset + at, next - at), follow || next < end, depth)
      if (ino < 0) return withRest(ino, view, next, end)
      at = next
    }
    return view.getUint8(end - 1) === SLASH && !isDirectory(ino) ? -Errno.NOTDIR : ino
  }
  function stepComputed(directory: number, bytes: Uint8Array, follow: boolean, depth: number): number {
    if (!maySearch(directory)) return -Errno.ACCES
    if (bytes.length > LONGEST_NAME) return -Errno.NAMETOOLONG
    const computed = around.computed()
    const step = String.fromCharCode(...bytes)
    if (step === ".") return directory
    if (step === "..") return directory >= COMPUTED ? computed.parentOf(directory) : above(directory)
    const found = computed.lookUp(directory, step)
    if (found < 0 || !follow || computed.typeOf(found) !== FileType.LINK) return found
    if (++who[Who.LINKS]! > LINKS_MAX) return -Errno.LOOP
    const target = computed.follow(found)
    if (typeof target === "number") return isOutside(target) ? leave(text, target, 0, 0, true) : target
    const to = targetAt(depth)
    const size = putInto(to, target)
    return size < 0 ? size : walk(to, directory, 0, size, true, depth + 1)
  }
  function computedLeaf(directory: number, follow: boolean): number {
    who[Who.FLEETING] = 1
    return stepComputed(directory, nameBytes.subarray(0, who[Who.NAME_LENGTH]), follow, 1)
  }

  function parent(view: DataView, limit: number, dir: number, path: number, length: number): number {
    if (path + length + SLACK > limit) {
      copy(view, path, length)
      return parentIn(text, TEXT_LIMIT, dir, 0, length)
    }
    return parentIn(view, limit, dir, path, length)
  }
  function parentIn(view: DataView, limit: number, dir: number, path: number, length: number): number {
    let end = path + length
    while (end > path + 1 && view.getUint8(end - 1) === SLASH) end--
    let from = end
    while (from > path && view.getUint8(from - 1) !== SLASH) from--
    const ino = from === path ? dir : find(view, limit, dir, path, Math.max(1, from - path - 1), 1)
    if (ino < 0) return withRest(ino, view, from - 1, path + length)
    if (isOutside(ino)) return leave(view, ino, path, path + length, true)
    if (!isDirectory(ino)) return -Errno.NOTDIR
    if (!maySearch(ino)) return -Errno.ACCES
    const own = end - from
    if (own > LONGEST_NAME) return -Errno.NAMETOOLONG
    who[Who.SLASH_BEHIND] = end < path + length ? 1 : 0
    readName(view, from, own)
    return ino
  }
  function readName(view: DataView, from: number, length: number): void {
    const count = (length + 3) >> 2
    let word = 0
    for (let i = 0; i < count; i++) {
      word = view.getInt32(from + i * 4, true)
      if (i === count - 1 && (length & 3) !== 0) word &= low(length & 3)
      name[i] = word
    }
    who[Who.NAME_WORDS] = count
    who[Who.NAME_LENGTH] = length
    who[Who.NAME_HASH] = hashOf(name, length)
    who[Who.LAST] = Last.NAME
    if (length <= 2 && (length === 0 || word === DOT || word === DOT_DOT)) who[Who.LAST] = length
  }
  /** Where the chain begins that a name belongs to, from the start of the store on. */
  function bucketOf(directory: number, hash: number): number {
    const spread = Math.imul(hash ^ Math.imul(directory, Mix.WORD), Mix.BUCKET)
    return BUCKETS + ((spread ^ (spread >>> 15)) & BUCKET_MASK)
  }

  function entry(directory: number): number {
    const hash = who[Who.NAME_HASH]!
    const length = who[Who.NAME_LENGTH]!
    const count = who[Who.NAME_WORDS]!
    let d = w[HEAD + bucketOf(directory, hash)]!
    // During a change a chain can lead anywhere, also in a circle.
    for (let steps = 0; d > 0 && d < DENTRIES_END && steps < DENTRIES_END; steps++) {
      const r = DENTRIES + d * D.WORDS
      if (w[r + D.HASH] === hash && w[r + D.PARENT] === directory && (w[r + D.LENGTH]! & NAME_LENGTH) === length && isName(r, count)) return d
      d = w[r + D.BUCKET_NEXT]!
    }
    // Only now, so that a name that is there costs nothing more.
    if (w[INODES + directory * I.WORDS + I.ABSENT] === 0) return 0
    who[Who.ABSENT] = directory
    return NAMELESS
  }
  /** The one above a removed directory may be gone too, or in another row by now. */
  function above(directory: number): number {
    const r = INODES + directory * I.WORDS
    const over = w[r + I.PARENT]!
    if (w[r + I.NLINK] !== 0) return over
    const p = INODES + over * I.WORDS
    const isStillThere = w[p + I.MODE]! >>> 16 === FileType.DIR && w[p + I.NLINK] !== 0 && (w[p + I.FILE]! & ~ON_DISK) === w[r + I.ABOVE] && w[p + I.VOLUME] === w[r + I.VOLUME]
    return isStillThere ? over : directory
  }
  function isName(r: number, count: number): boolean {
    if (count > INLINE_NAME_WORDS) return isLongName(r, count)
    for (let i = 0; i < count; i++) if (w[r + D.NAME + i] !== name[i]) return false
    return true
  }
  function isLongName(r: number, count: number): boolean {
    let slot = w[r + D.NAME]!
    for (let i = 0; i < count; i++) {
      const within = i % OVERFLOW_WORDS
      if (i > 0 && within === 0) slot = w[DENTRIES + slot * D.WORDS + O.NEXT]!
      if (w[DENTRIES + slot * D.WORDS + O.NAME + within] !== name[i]) return false
    }
    return true
  }

  function may(ino: number, mode: number, want: number): boolean {
    const uid = who[Who.UID]!
    if (uid === 0) return true
    const r = INODES + ino * I.WORDS
    const shift = w[r + I.UID] === uid ? 6 : w[r + I.GID] === who[Who.GID] ? 3 : 0
    return ((mode >> shift) & want) === want
  }
  function refusal(ino: number, flags: number): number {
    const mode = w[INODES + ino * I.WORDS + I.MODE]!
    const type = mode >>> 16
    const isPathOnly = (flags & OpenFlag.PATH) !== 0
    // `O_PATH` opens only the name.
    const isChange = !isPathOnly && (flags & (OpenFlag.WRITE | OpenFlag.TRUNC)) !== 0
    if (type === FileType.LINK && !isPathOnly) return -Errno.LOOP
    if (type !== FileType.DIR && (flags & OpenFlag.DIRECTORY) !== 0) return -Errno.NOTDIR
    if (type === FileType.DIR && isChange) return -Errno.ISDIR
    if (isPathOnly || may(ino, mode, ((flags & OpenFlag.READ) !== 0 ? May.READ : 0) | (isChange ? May.WRITE : 0))) return 0
    return -Errno.ACCES
  }

  function targetAt(depth: number): DataView {
    return (targets[depth] ??= new DataView(new ArrayBuffer(TEXT_LIMIT)))
  }
  function throughLink(dir: number, link: number, depth: number): number {
    if (++who[Who.LINKS]! > LINKS_MAX) return -Errno.LOOP
    const target = targetAt(depth)
    const size = readLink(link, target)
    if (size === 0) return -Errno.NOENT
    who[Who.LINKED]! += size
    if (who[Who.LINKED]! > MOST_LINK_TEXT) return -Errno.LOOP
    return walk(target, dir, 0, size, true, depth + 1)
  }
  function readLink(link: number, to: DataView): number {
    const r = INODES + link * I.WORDS
    const size = sizeOf(r)
    if (!(size > 0 && size <= PAGE)) return 0
    const count = (size + 3) >> 2
    let slot = w[r + I.DIRECT]!
    for (let i = 0; i < count; i++) {
      const within = i % OVERFLOW_WORDS
      if (i > 0 && within === 0) slot = w[DENTRIES + slot * D.WORDS + O.NEXT]!
      // A list that ends early is one that changes at this moment. Whoever asked finds that out.
      if (!(slot > 0 && slot < DENTRIES_END)) return 0
      to.setInt32(i * 4, w[DENTRIES + slot * D.WORDS + O.NAME + within]!, true)
    }
    return size
  }
  function sizeOf(r: number): number {
    pair[0] = w[r + I.SIZE]!
    pair[1] = w[r + I.SIZE + 1]!
    return pairFloat[0]!
  }
}
