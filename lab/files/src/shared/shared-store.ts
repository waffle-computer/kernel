import { DirSink, Errno, FileType, LockKind, OpenFlag, ROOT_INO, Stat, Store } from "../store.ts"
import type { ComputedFiles } from "./computed.ts"
import {
  COMPUTED, DentryField as D, DentryFlag, DIRECT_PAGES, DiskState, END, FIRST_VOLUME, HandleField as H, Head, INLINE_NAME_WORDS, InodeField as I, Layout, LONGEST_NAME, MEMORY_SHARE, ModeFlag,
  MountField, OVERFLOW_WORDS, OverflowField as O, PAGE, PAGE_WORDS, PageField as P, PageState, PERMISSIONS, STEP_PAGES, VOLUME_SHIFT,
} from "./layout.ts"
import { SharedLock } from "./lock.ts"
import { mountRow } from "./mounts.ts"
import { closeSequences, settle, undoAll } from "./undo.ts"

/** A reader met a half-made change: read again. Never an errno. */
const TORN = -100_000
/** A change needs the page in `cold`, which is only on disk. Never an errno. */
const COLD = -100_001
/** Nobody has this name, in a directory where that is not the last word: see `ModeFlag`. */
export const UNKNOWN = -100_002
/** How often a write that finds no free page asks the disk for some. */
const ROOM_TRIES = 6
/** A change needs at most three cold pages. When they do not come together, unsaved pages leave them no room. */
const COLD_TRIES = 8
const LOOP_MAX = 40
/** Permission bits of one of owner, group and others. */
const May = { READ: 4, WRITE: 2, SEARCH: 1 } as const
const SEARCH_BITS = 0o111
/** Bytes of a file. Its page map has no place for more. */
export const SIZE_MOST = (DIRECT_PAGES + PAGE_WORDS + PAGE_WORDS * PAGE_WORDS) * PAGE
/** What of `from` still fits into a file at `start`. */
export const cutToFit = (from: Uint8Array, start: number): Uint8Array =>
  start + from.length <= SIZE_MOST ? from : from.subarray(0, Math.max(0, SIZE_MOST - start))
const TRIES_BEFORE_LOCK = 64
const load = Atomics.load
const store = Atomics.store

/**
 * Changes leave this many pages free, so that a page that is only on disk always finds room, even when all others are
 * unsaved and the disk is full. A change needs at most three of them at once.
 */
const keptForLoads = (at: Layout): number => Math.max(4, at.pages >> 6)

/** One write step may take this many pages. It is half of what can be made free at any time. */
export const stepPages = (at: Layout): number => Math.min(STEP_PAGES, at.pages >> 4)
/**
 * A sixteenth of all pages is only for programs that need few. One that has taken more than `modest` since the last
 * commit, or wants more than that at once, leaves them. Or a program that streams would make all others wait for the disk.
 */
const setAside = (at: Layout): number => at.pages >> 4
const modest = (at: Layout): number => Math.max(4, at.pages >> 6)

/** What an open file with these flags lets its user do. */
const wanted = (flags: number): number => ((flags & OpenFlag.READ) !== 0 ? May.READ : 0) | ((flags & (OpenFlag.WRITE | OpenFlag.TRUNC)) !== 0 ? May.WRITE : 0)

export const ReadMode = { SEQUENCE: "sequence", LOCK: "lock" } as const
export type ReadMode = (typeof ReadMode)[keyof typeof ReadMode]

/** What a cold page needs: someone who can read the disk. */
export interface PageLoader {
  /** Bring pages of an inode into memory. 0, or -errno. */
  load(ino: number, firstPage: number, count: number): number
}

/**
 * Option 3: every Worker reads and changes the one shared state itself.
 *
 * Changes hold one lock. Each word an operation is about to change goes to the undo log first, so an
 * operation cut short is undone by `recover`. Readers take no lock: they read the sequence word, read, and
 * read it again. It is odd during a change and never returns to an earlier value.
 */
export class SharedStore implements Store {
  /** From the start of the store on. */
  readonly w: Int32Array
  /** The whole shared memory, which the undo log is about. */
  private readonly all: Int32Array
  readonly bytes: Uint8Array
  readonly lock: SharedLock
  readMode: ReadMode = ReadMode.SEQUENCE
  loader: PageLoader | undefined
  /** Who knows the files that are computed. */
  computed: ComputedFiles | undefined
  onSync: () => number = () => 0
  retries = 0
  private readonly f: Float64Array
  private namesOpen = false
  /** This change made readers wait. */
  private isReadersWait = false
  /** The disk has to hear of what was changed since the lock was taken. */
  private isForDisk = false
  /** The name being looked up, packed as words, with its length and hash. */
  private readonly name = new Int32Array(64)
  private readonly nameBytes = new Uint8Array(this.name.buffer)
  private nameLength = 0
  private nameHash = 0
  /** For whom paths are looked up and files made. Root by default. */
  uid = 0
  gid = 0
  private leafFrom = 0
  private leafTo = 0
  private readonly pair = new Int32Array(2)
  private readonly pairFloat = new Float64Array(this.pair.buffer)
  /** A word only this Worker writes, for a store that orders its earlier plain reads. */
  private readonly fence = new Int32Array(new SharedArrayBuffer(4))
  private readonly durable: boolean

  constructor(
    readonly memory: SharedArrayBuffer,
    readonly at: Layout,
    /** Whose handles these are, and by default the number that stands in the lock. */
    readonly owner: number,
    lockAs = owner,
  ) {
    this.all = new Int32Array(memory)
    this.w = new Int32Array(memory, at.base * 4)
    this.f = new Float64Array(memory, at.base * 4)
    this.bytes = new Uint8Array(memory, at.base * 4)
    this.lock = new SharedLock(this.w, lockAs)
    // It looks only once whether changes are saved, so this must be known by now.
    if (this.w[Head.INODE_HIGH] === 0) throw new Error("this memory has no file system yet")
    this.durable = this.w[Head.DURABLE] === 1
  }

  /** Make an empty file system. Before any other Worker sees the memory. */
  static format(memory: SharedArrayBuffer, at: Layout, durable: boolean): void {
    const w = new Int32Array(memory, at.base * 4)
    w[Head.PAGE_AT] = at.page
    w[Head.PAGES] = at.pages
    w[Head.INODE_HIGH] = ROOT_INO + 1
    w[Head.DENTRY_HIGH] = 1
    w[Head.PAGE_HIGH] = 1
    w[Head.HANDLE_HIGH] = 1
    w[Head.PAGES_LEFT] = at.pages - 1
    w[Head.DIRTY_INODES] = w[Head.DIRTY_DENTRIES] = w[Head.DIRTY_PAGES] = END
    w[Head.DURABLE] = durable ? 1 : 0
    w[mountRow(FIRST_VOLUME) + MountField.LIMIT] = Math.floor(at.pages * MEMORY_SHARE)
    w[Head.DISK_IDLE] = DiskState.AWAKE
    const root = at.inode + ROOT_INO * I.WORDS
    w[root + I.MODE] = (FileType.DIR << 16) | 0o755
    w[root + I.NLINK] = 2
    w[root + I.PARENT] = ROOT_INO
    w[root + I.COOKIE] = 3
    const f = new Float64Array(memory, at.base * 4)
    for (const field of [I.ATIME, I.MTIME, I.CTIME]) f[(root + field) >> 1] = Date.now()
  }

  // ---- The operation frame ----

  /** Take the lock. A change that a throw of this Worker left open is undone or finished first. */
  private enter(): void {
    if (this.lock.take()) this.repair()
  }
  /** How often a call that threw left a change open. */
  repairs = 0
  private repair(): number {
    this.repairs++
    const undone = settle(this.all, this.at)
    this.finishDying()
    // The change may have been over, and only the disk not told yet.
    if (this.durable) this.tellDisk()
    return undone
  }

  private begin(): void {
    this.enter()
    this.isForDisk = false
    this.isVolumeFull = false
    this.fresh()
  }
  private fresh(): void {
    this.namesOpen = false
    this.isReadersWait = false
    this.released = 0
    this.spared = 0
    // Left over when the last change was undone.
    this.replaced.length = 0
  }

  /** The change is done. From here on it cannot be undone, and readers see it. The lock stays. */
  private finish(): void {
    const count = this.w[Head.UNDO]!
    // While it can still be undone: one change too many does no harm, and one that was not counted would.
    if (this.isForDisk) this.w[Head.CHANGES] = this.w[Head.CHANGES]! + 1
    // The mark comes before the first reader can see the change: a kill from here on finishes it.
    if (this.isReadersWait) {
      this.mark(-count)
      closeSequences(this.all, this.at, count)
    }
    this.mark(0)
    if (this.released !== 0) Atomics.notify(this.w, this.released)
    this.fresh()
  }

  /** Wake the disk Worker if it must know, then let the next one in. In this order, or a kill between them would leave a change unsaved. */
  private leave(): number {
    this.tellIfChanged()
    this.lock.drop()
    return 0
  }

  private end(): number {
    this.finish()
    return this.leave()
  }

  /** End an operation that changed nothing yet, or undo what it changed. */
  private abort(errno: number): number {
    undoAll(this.all, this.at, this.w[Head.UNDO]!)
    store(this.w, Head.UNDO, 0)
    this.isForDisk = false
    this.fresh()
    this.lock.drop()
    return errno
  }

  private tellIfChanged(): void {
    if (this.isForDisk) this.tellDisk()
    this.isForDisk = false
  }
  private tellDisk(): void {
    const w = this.w
    const disk = load(w, Head.DISK_IDLE)
    const full = w[Head.DIRTY_PAGE_COUNT]! > this.at.pages >> 2
    if (disk !== DiskState.IDLE && !(disk === DiskState.GATHERING && full)) return
    if (Atomics.compareExchange(w, Head.DISK_IDLE, disk, DiskState.AWAKE) !== disk) return
    Atomics.add(w, Head.DISK_WAKE, 1)
    Atomics.notify(w, Head.DISK_WAKE)
  }

  /** Protected, as `mark` is, so that a test can stop a Worker between any two steps. */
  protected set(address: number, value: number): void {
    const w = this.w
    const n = w[Head.UNDO]!
    const log = this.at.undo + n * 2
    w[log] = this.at.base + address
    w[log + 1] = w[address]!
    // Plain stores: other Workers look at the log only once this one has stopped, and at the rest only after
    // the version word, which `openInode` and `openNames` order before what follows.
    w[Head.UNDO] = n + 1
    w[address] = value
  }

  protected mark(count: number): void {
    store(this.w, Head.UNDO, count)
  }

  private setFloat(address: number, value: number): void {
    this.pairFloat[0] = value
    this.set(address, this.pair[0]!)
    this.set(address + 1, this.pair[1]!)
  }

  private openNames(): void {
    if (this.namesOpen) return
    this.namesOpen = true
    this.openSequence(Head.NAMES, this.w[Head.NAMES]!)
  }

  /** For changes that can make an answer wrong which led somewhere. */
  private openMoved(): void {
    const seq = this.w[Head.MOVED]!
    if ((seq & 1) === 0) this.openSequence(Head.MOVED, seq)
  }

  /** Make readers of this inode wait. `record` is its first word. */
  private openInode(record: number): void {
    const seq = this.w[record + I.SEQ]!
    if ((seq & 1) !== 0) return
    this.openSequence(record + I.SEQ, seq)
  }

  /** On ARM a plain store may move above an atomic one, but not above the atomic load behind it. */
  private openSequence(address: number, seq: number): void {
    this.isReadersWait = true
    this.set(address, seq + 1)
    store(this.w, address, seq + 1)
    load(this.w, address)
  }

  // ---- Reading without the lock ----

  private inode(ino: number): number {
    return this.at.inode + ino * I.WORDS
  }
  volumeOf(ino: number): number {
    return this.w[this.inode(ino) + I.SAVED]! >>> VOLUME_SHIFT
  }
  /** Changes of this inode go to the disk. */
  private isKept(ino: number): boolean {
    return this.durable && this.volumeOf(ino) === FIRST_VOLUME
  }

  /** Run `attempt` until nothing changed under it. */
  private consistent(sequence: number, attempt: () => number): number {
    const w = this.w
    if (this.readMode === ReadMode.LOCK) return this.locked(attempt)
    for (let i = 0; i < TRIES_BEFORE_LOCK; i++) {
      const before = load(w, sequence)
      if ((before & 1) === 0) {
        const result = this.attempt(attempt, sequence, before)
        store(this.fence, 0, 0)
        if (load(w, sequence) === before && result !== TORN) return result
      }
      this.retries++
    }
    return this.locked(attempt)
  }

  /** Links read during a change can lead outside the tables, which throws. Only then is that not an error. */
  private attempt(attempt: () => number, sequence: number, before: number): number {
    try {
      return attempt()
    } catch (error) {
      if (load(this.w, sequence) === before) throw error
      return TORN
    }
  }

  private locked(attempt: () => number): number {
    this.enter()
    const result = attempt()
    this.lock.drop()
    return result
  }

  private readFloat(address: number): number {
    this.pair[0] = this.w[address]!
    this.pair[1] = this.w[address + 1]!
    return this.pairFloat[0]!
  }

  private fill(ino: number, out: Stat): number {
    const w = this.w
    const r = this.inode(ino)
    const mode = w[r + I.MODE]!
    if (mode === 0) return TORN
    out.ino = ino
    out.type = mode >>> 16
    out.mode = mode & PERMISSIONS
    out.uid = w[r + I.UID]!
    out.gid = w[r + I.GID]!
    out.aux = out.type === FileType.DIR ? 0 : w[r + I.AUX]!
    out.nlink = w[r + I.NLINK]!
    out.volume = w[r + I.SAVED]! >>> VOLUME_SHIFT
    out.size = this.readFloat(r + I.SIZE)
    out.atime = this.readFloat(r + I.ATIME)
    out.mtime = this.readFloat(r + I.MTIME)
    out.ctime = this.readFloat(r + I.CTIME)
    return 0
  }

  // ---- Names ----

  private pack(path: string, from: number, to: number): void {
    const bytes = this.nameBytes
    const length = to - from
    const words = this.name
    words[(length - 1) >> 2] = 0
    for (let i = 0; i < length; i++) bytes[i] = path.charCodeAt(from + i)
    let hash = 0
    for (let i = 0; i < (length + 3) >> 2; i++) {
      const mixed = Math.imul(hash ^ words[i]!, 0x9e3779b1)
      hash = mixed ^ (mixed >>> 15)
    }
    // The length comes last, so that a name can be hashed while its end is still being looked for.
    this.nameLength = length
    this.nameHash = hash ^ length
  }

  private bucketOf(parent: number): number {
    const mixed = Math.imul(this.nameHash ^ Math.imul(parent, 0x9e3779b1), 0x85ebca77)
    return this.at.buckets + ((mixed ^ (mixed >>> 15)) & this.at.bucketMask)
  }

  /** The dentry of the packed name in `parent`, 0, or `TORN`. */
  private find(parent: number): number {
    const w = this.w
    const wanted = this.nameLength
    let steps = 0
    for (let d = w[this.bucketOf(parent)]!; d > 0; ) {
      const r = this.at.dentry + d * D.WORDS
      if (w[r + D.HASH]! === this.nameHash && w[r + D.PARENT]! === parent && (w[r + D.LENGTH]! & 0xffff) === wanted && this.sameName(r)) return d
      d = w[r + D.BUCKET_NEXT]!
      if (++steps > this.at.dentries) return TORN
    }
    return 0
  }

  private sameName(r: number): boolean {
    const w = this.w
    const count = (this.nameLength + 3) >> 2
    if (count <= INLINE_NAME_WORDS) {
      for (let i = 0; i < count; i++) if (w[r + D.NAME + i]! !== this.name[i]) return false
      return true
    }
    let slot = w[r + D.NAME]!
    for (let i = 0; i < count; i++) {
      const within = i % OVERFLOW_WORDS
      if (i > 0 && within === 0) slot = w[this.at.dentry + slot * D.WORDS + O.NEXT]!
      if (w[this.at.dentry + slot * D.WORDS + O.NAME + within]! !== this.name[i]) return false
    }
    return true
  }

  nameOf(d: number): string {
    const w = this.w
    const r = this.at.dentry + d * D.WORDS
    const length = w[r + D.LENGTH]! & 0xffff
    const inline = length <= INLINE_NAME_WORDS * 4
    let slot = w[r + D.NAME]!
    let text = ""
    for (let i = 0; i < length; i += 4) {
      const within = (i >> 2) % OVERFLOW_WORDS
      if (!inline && i > 0 && within === 0) slot = w[this.at.dentry + slot * D.WORDS + O.NEXT]!
      const word = w[inline ? r + D.NAME + (i >> 2) : this.at.dentry + slot * D.WORDS + O.NAME + within]!
      const left = length - i
      text += left >= 4
        ? String.fromCharCode(word & 255, (word >>> 8) & 255, (word >>> 16) & 255, word >>> 24)
        : String.fromCharCode(word & 255, (word >>> 8) & 255, (word >>> 16) & 255).slice(0, left)
    }
    return text
  }

  // ---- Who may do what ----

  /** The bits of `want` that this user has: 4 to read, 2 to write, 1 to search. Root has them all. */
  private may(ino: number, want: number): boolean {
    if (this.uid === 0) return true
    const r = this.inode(ino)
    const mode = this.w[r + I.MODE]!
    if (this.w[r + I.UID]! === this.uid) return ((mode >> 6) & want) === want
    if (this.w[r + I.GID]! === this.gid) return ((mode >> 3) & want) === want
    return (mode & want) === want
  }
  maySearch(ino: number): boolean {
    return ino >= COMPUTED ? this.uid === 0 || this.computed!.maySearch(ino) : this.may(ino, May.SEARCH)
  }
  /** Names may be added to and taken from this directory. */
  private mayChange(directory: number): boolean {
    return this.may(directory, May.WRITE | May.SEARCH)
  }
  /** 0 when a name may be added, or -errno. A directory that was removed takes none, though somebody may still work in it. */
  private refuseNew(directory: number): number {
    if (this.w[this.inode(directory) + I.NLINK] === 0) return -Errno.NOENT
    return this.mayChange(directory) ? 0 : -Errno.ACCES
  }

  /** Links on the way so far, in one call. */
  private links = 0
  private walk(dir: number, path: string, from: number, end: number, follow: boolean, depth: number): number {
    if (path.length === 0) return -Errno.NOENT
    if (depth === 0) this.links = 0
    const w = this.w
    const isAbsolute = path.charCodeAt(from) === 47
    if (!isAbsolute && dir >= COMPUTED) return this.walkComputed(dir, path, from, end, follow, depth)
    let ino = isAbsolute ? ROOT_INO : dir
    let at = from
    while (at < end) {
      if (path.charCodeAt(at) === 47) {
        at++
        if (at === end && w[this.inode(ino) + I.MODE]! >>> 16 !== FileType.DIR) return -Errno.NOTDIR
        continue
      }
      let next = at + 1
      while (next < end && path.charCodeAt(next) !== 47) next++
      if (w[this.inode(ino) + I.MODE]! >>> 16 !== FileType.DIR) return -Errno.NOTDIR
      if (!this.may(ino, May.SEARCH)) return -Errno.ACCES
      const dots = path.charCodeAt(at) === 46 ? next - at : 0
      if (dots === 2 && path.charCodeAt(at + 1) === 46) ino = w[this.inode(ino) + I.PARENT]!
      else if (dots !== 1) {
        if (next - at > LONGEST_NAME) return -Errno.NAMETOOLONG
        this.pack(path, at, next)
        const d = this.find(ino)
        if (d === TORN) return TORN
        if (d === 0) return this.isComputed(ino) ? this.walkComputed(ino, path, at, end, follow, depth) : this.missing(ino)
        const child = w[this.at.dentry + d * D.WORDS + D.CHILD]!
        if (w[this.inode(child) + I.MODE]! >>> 16 === FileType.LINK && (follow || next < end)) {
          // All links on the way count, not only nested ones: links that name each other branch without end.
          if (++this.links > LOOP_MAX) return -Errno.LOOP
          const target = this.linkText(child)
          ino = this.walk(ino, target, 0, target.length, true, depth + 1)
          if (ino < 0) return ino
          if (ino >= COMPUTED) return this.walkComputed(ino, path, next, end, follow, depth)
        } else ino = child
      }
      at = next
    }
    return ino
  }

  /** Names in this directory are not in the table. */
  private isComputed(directory: number): boolean {
    return directory >= COMPUTED || (this.w[this.inode(directory) + I.MODE]! & ModeFlag.NAMES_COMPUTED) !== 0
  }
  private isDirectory(ino: number): boolean {
    const type = ino >= COMPUTED ? this.computed!.typeOf(ino) : this.w[this.inode(ino) + I.MODE]! >>> 16
    return type === FileType.DIR
  }
  /** The rest of a walk from a computed directory on. It may lead out again. */
  private walkComputed(directory: number, path: string, from: number, end: number, follow: boolean, depth: number): number {
    let ino = directory
    for (let at = from; at < end; ) {
      if (path.charCodeAt(at) === 47) {
        at++
        continue
      }
      if (!this.isDirectory(ino)) return -Errno.NOTDIR
      if (!this.isComputed(ino)) return this.walk(ino, path, at, end, follow, depth + 1)
      let next = at + 1
      while (next < end && path.charCodeAt(next) !== 47) next++
      ino = this.stepComputed(ino, path.slice(at, next), follow || next < end, depth)
      if (ino < 0) return ino
      at = next
    }
    return path.charCodeAt(end - 1) === 47 && !this.isDirectory(ino) ? -Errno.NOTDIR : ino
  }
  private stepComputed(directory: number, name: string, follow: boolean, depth: number): number {
    const computed = this.computed!
    if (!this.maySearch(directory)) return -Errno.ACCES
    if (name === ".") return directory
    if (name === "..") return directory >= COMPUTED ? computed.parentOf(directory) : this.w[this.inode(directory) + I.PARENT]!
    const found = computed.lookUp(directory, name)
    if (found < 0 || !follow || computed.typeOf(found) !== FileType.LINK) return found
    if (++this.links > LOOP_MAX) return -Errno.LOOP
    const target = computed.follow(found)
    return typeof target === "number" ? target : this.walk(directory, target, 0, target.length, true, depth + 1)
  }

  /** Why a name that is not in `parent` cannot be found. */
  private missing(parent: number): number {
    return (this.w[this.inode(parent) + I.MODE]! & ModeFlag.NAMES_COME) === 0 ? -Errno.NOENT : this.unknown(parent)
  }
  /** `ENOENT`, or `UNKNOWN` when whoever calls can find out more about the packed name. */
  protected unknown(_parent: number): number {
    return -Errno.NOENT
  }

  private linkText(ino: number): string {
    const r = this.inode(ino)
    const size = this.readFloat(r + I.SIZE)
    const page = this.w[r + I.DIRECT]!
    let text = ""
    if (page <= 0 || size > PAGE) return text
    const at = (this.at.page + page * PAGE_WORDS) * 4
    for (let i = 0; i < size; i++) text += String.fromCharCode(this.bytes[at + i]!)
    return text
  }

  /** The directory of the last component, whose bounds go to `leafFrom` and `leafTo`. */
  private parentOf(dir: number, path: string, depth = 0): number {
    let end = path.length
    while (end > 1 && path.charCodeAt(end - 1) === 47) end--
    const slash = path.lastIndexOf("/", end - 1)
    this.leafFrom = slash + 1
    this.leafTo = end
    const parent = slash < 0 ? (path.length === 0 ? -Errno.NOENT : dir) : this.walk(dir, path, 0, slash + 1, true, depth)
    if (parent < 0) return parent
    if (!this.isDirectory(parent)) return -Errno.NOTDIR
    if (!this.maySearch(parent)) return -Errno.ACCES
    return end - slash - 1 > LONGEST_NAME ? -Errno.NAMETOOLONG : parent
  }

  /**
   * The name of the last component, which is packed now, or 0. In a computed directory nobody can change names: there it is
   * `-there` when the name exists, or why it does not.
   */
  private leaf(parent: number, path: string, there: number): number {
    this.pack(path, this.leafFrom, this.leafTo)
    if (!this.isComputed(parent)) return this.find(parent)
    const found = this.walkComputed(parent, path, this.leafFrom, this.leafTo, false, 0)
    return found < 0 ? found : -there
  }
  private leafIsDots(path: string): boolean {
    const n = this.leafTo - this.leafFrom
    if (n === 0) return true
    return n <= 2 && path.charCodeAt(this.leafFrom) === 46 && path.charCodeAt(this.leafTo - 1) === 46
  }
  /** Why `/`, `.` and `..` cannot be removed, as Linux has it. */
  private keepsDots(directory: boolean): number {
    if (!directory) return -Errno.ISDIR
    const n = this.leafTo - this.leafFrom
    if (n === 0) return -Errno.BUSY
    return n === 1 ? -Errno.INVAL : -Errno.NOTEMPTY
  }

  // ---- Allocation, under the lock ----

  /** Take a slot from a free list or from above the high mark. 0 when the table is full. */
  private take(freeHead: number, highMark: number, table: number, words: number, limit: number, link: number): number {
    const w = this.w
    const free = w[freeHead]!
    if (free !== 0) {
      this.set(freeHead, w[table + free * words + link]!)
      return free
    }
    const next = w[highMark]!
    if (next >= limit) return 0
    this.set(highMark, next + 1)
    return next
  }

  /** Protected, for whoever mounts volumes. */
  protected newInode(type: number, mode: number, now: number, volume: number): number {
    const ino = this.take(Head.INODE_FREE, Head.INODE_HIGH, this.at.inode, I.WORDS, this.at.inodes, I.DIRTY)
    if (ino === 0) return 0
    const r = this.inode(ino)
    this.openInode(r)
    this.set(r + I.MODE, (type << 16) | mode)
    this.set(r + I.UID, this.uid)
    this.set(r + I.GID, this.gid)
    this.set(r + I.NLINK, type === FileType.DIR ? 2 : 1)
    this.setFloat(r + I.SIZE, 0)
    this.setFloat(r + I.ATIME, now)
    this.setFloat(r + I.MTIME, now)
    this.setFloat(r + I.CTIME, now)
    this.set(r + I.DIRTY, 0)
    this.set(r + I.COOKIE, 3)
    this.set(r + I.AUX, 0)
    if (volume !== FIRST_VOLUME) this.set(r + I.SAVED, volume << VOLUME_SHIFT)
    this.dirtyInode(ino)
    return ino
  }

  private dirtyInode(ino: number): void {
    if (!this.isKept(ino)) return
    this.isForDisk = true
    const r = this.inode(ino)
    if (this.w[r + I.DIRTY] !== 0) return
    this.set(r + I.DIRTY, this.w[Head.DIRTY_INODES]!)
    this.set(Head.DIRTY_INODES, ino)
  }

  /** Pages this change must leave to others. */
  private spared = 0
  /** Pages this Worker has taken since the commit with this number. */
  private taken = 0
  private takenSince = 0
  /** Before a change that needs about `count` pages. */
  private plan(count: number): void {
    const commits = this.w[Head.COMMITS]!
    if (commits !== this.takenSince) this.taken = 0
    this.takenSince = commits
    this.spared = this.taken + count > modest(this.at) ? setAside(this.at) : 0
  }
  /** A page for contents, or for a map when `index` is -1. */
  private newPage(ino: number, index: number): number {
    const volume = this.volumeOf(ino)
    if (volume !== FIRST_VOLUME && this.isFull(volume)) return 0
    // One to take again is on the list for the disk.
    const page = (index < 0 || volume !== FIRST_VOLUME ? 0 : this.pageAgain()) || this.freshPage()
    if (page === 0) return 0
    if (volume !== FIRST_VOLUME) this.countPages(volume, 1)
    const r = this.at.pageTable + page * P.WORDS
    this.set(r + P.INODE, ino)
    this.set(r + P.INDEX, index)
    this.set(r + P.PLACE, 0)
    this.w[r + P.USED] = 0
    return page
  }
  /** What a change needed, a volume in memory did not have. No disk can help. */
  private isVolumeFull = false
  private isFull(volume: number): boolean {
    this.isVolumeFull = [volume, FIRST_VOLUME].some((each) => this.w[mountRow(each) + MountField.PAGES]! >= this.w[mountRow(each) + MountField.LIMIT]!)
    return this.isVolumeFull
  }
  private countPages(volume: number, change: number): void {
    for (const each of [volume, FIRST_VOLUME]) {
      const at = mountRow(each) + MountField.PAGES
      this.set(at, this.w[at]! + change)
    }
  }
  private freshPage(): number {
    if (this.durable && this.w[Head.PAGES_LEFT]! <= keptForLoads(this.at) + this.spared) return 0
    const page = this.take(Head.PAGE_FREE, Head.PAGE_HIGH, this.at.pageTable, P.WORDS, this.at.pages, P.NEXT)
    if (page === 0) return 0
    this.set(Head.PAGES_LEFT, this.w[Head.PAGES_LEFT]! - 1)
    this.set(this.at.pageTable + page * P.WORDS + P.STATE, 0)
    this.taken++
    return page
  }
  /**
   * An unsaved page that was replaced or cut off. It is still on the dirty list and stays there. Without this, a
   * program that writes the same pages over and over would fill the cache with pages that nobody has any more.
   */
  private pageAgain(): number {
    const page = this.w[Head.PAGE_AGAIN]!
    if (page === 0) return 0
    const r = this.at.pageTable + page * P.WORDS
    this.set(Head.PAGE_AGAIN, this.w[r + P.AGAIN]!)
    this.set(r + P.STATE, PageState.DIRTY)
    return page
  }

  private dirtyPage(page: number): void {
    const r = this.at.pageTable + page * P.WORDS
    if (!this.isKept(this.w[r + P.INODE]!)) return
    this.isForDisk = true
    const state = this.w[r + P.STATE]!
    if ((state & PageState.DIRTY) !== 0) return
    this.set(r + P.STATE, state | PageState.DIRTY)
    this.set(r + P.PLACE, 0)
    this.set(r + P.NEXT, this.w[Head.DIRTY_PAGES]!)
    this.set(Head.DIRTY_PAGES, page)
    this.set(Head.DIRTY_PAGE_COUNT, this.w[Head.DIRTY_PAGE_COUNT]! + 1)
  }

  /** Note that these pages are in use. One that was just loaded for this very read has to be read once more. */
  private use(first: number, count: number): void {
    const w = this.w
    for (let at = this.at.pageTable + first * P.WORDS + P.USED; count > 0; count--, at += P.WORDS) if (w[at]! <= 0) w[at]!++
  }

  private freePage(page: number): void {
    const w = this.w
    const r = this.at.pageTable + page * P.WORDS
    const state = w[r + P.STATE]!
    if (state !== 0) this.set(r + P.STATE, state | PageState.DROPPED)
    if ((state & PageState.DIRTY) !== 0) {
      this.set(r + P.AGAIN, w[Head.PAGE_AGAIN]!)
      this.set(Head.PAGE_AGAIN, page)
    }
    if (state !== 0) return
    const volume = this.volumeOf(w[r + P.INODE]!)
    if (volume !== FIRST_VOLUME) this.countPages(volume, -1)
    this.set(r + P.PLACE, 0)
    this.set(r + P.NEXT, w[Head.PAGE_FREE]!)
    this.set(Head.PAGE_FREE, page)
    this.set(Head.PAGES_LEFT, w[Head.PAGES_LEFT]! + 1)
  }

  // ---- A file's page map ----

  /** Word that holds the page number of page `index`, or 0 when its map page is missing. `make` adds those. */
  private slotOf(ino: number, index: number, make: boolean): number {
    const r = this.inode(ino)
    if (index < DIRECT_PAGES) return r + I.DIRECT + index
    let rest = index - DIRECT_PAGES
    if (rest < PAGE_WORDS) return this.within(ino, r + I.INDIRECT, rest, make)
    rest -= PAGE_WORDS
    const middle = this.within(ino, r + I.DOUBLE, Math.floor(rest / PAGE_WORDS), make)
    return middle === 0 ? 0 : this.within(ino, middle, rest % PAGE_WORDS, make)
  }

  private within(ino: number, pointer: number, index: number, make: boolean): number {
    let page = this.w[pointer]!
    if (page === 0) {
      if (!make) return 0
      page = this.newPage(ino, -1)
      if (page === 0) return 0
      this.w.fill(0, this.at.page + page * PAGE_WORDS, this.at.page + (page + 1) * PAGE_WORDS)
      this.set(pointer, page)
    }
    return this.at.page + page * PAGE_WORDS + index
  }

  // ---- Files ----

  open(dir: number, path: string, flags: number, mode: number): number {
    const result = this.openStep(dir, path, flags, mode)
    if (result !== -Errno.NOSPC || !this.durable) return result
    return this.withRoom(0, () => this.openStep(dir, path, flags, mode))
  }
  private openStep(dir: number, path: string, flags: number, mode: number): number {
    this.begin()
    const ino = this.opened(dir, path, flags, mode)
    if (ino < 0) return this.abort(ino)
    const handle = this.newHandle(ino, flags, this.owner)
    if (handle === 0) return this.abort(-Errno.NFILE)
    this.end()
    return handle
  }
  /** The inode that a path opens, made or emptied as asked, or -errno. Inside a change. */
  private opened(dir: number, path: string, flags: number, mode: number): number {
    this.created = false
    const ino = (flags & OpenFlag.CREAT) !== 0 ? this.openCreating(dir, path, flags, mode, 0) : this.walk(dir, path, 0, path.length, (flags & OpenFlag.NOFOLLOW) === 0, 0)
    if (ino < 0) return ino
    if (ino >= COMPUTED) return this.computed!.mayOpen(ino, flags) || ino
    const r = this.inode(ino)
    const type = this.w[r + I.MODE]! >>> 16
    if (type === FileType.LINK && (flags & OpenFlag.PATH) === 0) return -Errno.LOOP
    if (type !== FileType.DIR && (flags & OpenFlag.DIRECTORY) !== 0) return -Errno.NOTDIR
    if (type === FileType.DIR && (flags & (OpenFlag.WRITE | OpenFlag.TRUNC)) !== 0) return -Errno.ISDIR
    // Whoever makes a file has it open as asked, whatever its mode says. `O_PATH` opens only the name.
    if (!this.created && (flags & OpenFlag.PATH) === 0 && !this.may(ino, wanted(flags))) return -Errno.ACCES
    if ((flags & OpenFlag.TRUNC) !== 0 && this.f[(r + I.SIZE) >> 1]! > 0) {
      const errno = this.cut(ino, 0)
      if (errno !== 0) return errno
    }
    return ino
  }
  /** An open file description for `owner`, or 0 when the table is full. Inside a change. */
  private newHandle(ino: number, flags: number, owner: number): number {
    const handle = this.take(Head.HANDLE_FREE, Head.HANDLE_HIGH, this.at.handle, H.WORDS, this.at.handles, H.NEXT)
    if (handle === 0) return 0
    const h = this.at.handle + handle * H.WORDS
    this.set(h + H.INODE, ino)
    this.set(h + H.FLAGS, flags)
    this.set(h + H.OWNER, owner)
    this.set(h + H.FLOCK, 0)
    this.set(h + H.DIR_AT, 0)
    this.set(h + H.POSITION, 0)
    this.set(h + H.POSITION + 1, 0)
    if (ino >= COMPUTED) return handle
    const opens = this.inode(ino) + I.OPENS
    this.set(opens, this.w[opens]! + 1)
    return handle
  }

  private created = false
  private openCreating(dir: number, path: string, flags: number, mode: number, depth: number): number {
    if ((flags & OpenFlag.DIRECTORY) !== 0) return -Errno.INVAL
    if (depth === 0) this.links = 0
    const parent = this.parentOf(dir, path, depth)
    if (parent < 0) return parent
    // A slash at the end asks for a directory, and this makes files.
    if (this.leafIsDots(path) || this.leafTo < path.length) return -Errno.ISDIR
    if (this.isComputed(parent)) return this.openThere(parent, path, flags)
    this.pack(path, this.leafFrom, this.leafTo)
    const d = this.find(parent)
    if (d === 0) {
      const missing = this.missing(parent)
      if (missing !== -Errno.NOENT) return missing
      this.created = true
      return this.add(parent, FileType.FILE, mode & 0o777)
    }
    if ((flags & OpenFlag.EXCL) !== 0) return -Errno.EXIST
    const ino = this.w[this.at.dentry + d * D.WORDS + D.CHILD]!
    const type = this.w[this.inode(ino) + I.MODE]! >>> 16
    if (type === FileType.DIR) return -Errno.ISDIR
    if (type !== FileType.LINK || (flags & OpenFlag.NOFOLLOW) !== 0) return ino
    return ++this.links > LOOP_MAX ? -Errno.LOOP : this.openCreating(parent, this.linkText(ino), flags, mode, depth + 1)
  }

  /** `O_CREAT` where nothing can be made. */
  private openThere(parent: number, path: string, flags: number): number {
    const mayFollow = (flags & (OpenFlag.EXCL | OpenFlag.NOFOLLOW)) === 0
    const found = this.walkComputed(parent, path, this.leafFrom, this.leafTo, mayFollow, 1)
    return found >= 0 && (flags & OpenFlag.EXCL) !== 0 ? -Errno.EXIST : found
  }

  /** A new inode under the packed name. */
  private add(parent: number, type: number, mode: number): number {
    const refused = this.refuseNew(parent)
    if (refused !== 0) return refused
    if (this.lacksRoom(parent)) return -Errno.NOSPC
    const now = Date.now()
    this.openNames()
    const ino = this.newInode(type, mode, now, this.volumeOf(parent))
    if (ino === 0 || this.attach(parent, ino) === 0) return -Errno.NOSPC
    const p = this.inode(parent)
    if (type === FileType.DIR) {
      this.set(this.inode(ino) + I.PARENT, parent)
      this.set(p + I.NLINK, this.w[p + I.NLINK]! + 1)
    }
    this.touch(parent, now)
    return ino
  }

  /** A directory's or file's contents changed now. */
  private touch(ino: number, now: number): void {
    const r = this.inode(ino)
    this.openInode(r)
    this.setFloat(r + I.MTIME, now)
    this.setFloat(r + I.CTIME, now)
    this.dirtyInode(ino)
  }

  /** Give the packed name in `parent` to `ino`. The names are open. 0 when there is no room. */
  private attach(parent: number, ino: number): number {
    const w = this.w
    const d = this.take(Head.DENTRY_FREE, Head.DENTRY_HIGH, this.at.dentry, D.WORDS, this.at.dentries, D.NEXT)
    if (d === 0) return 0
    const r = this.at.dentry + d * D.WORDS
    if (!this.putName(r)) return 0
    const p = this.inode(parent)
    const bucket = this.bucketOf(parent)
    const last = w[p + I.LAST]!
    this.openInode(p)
    this.set(r + D.PARENT, parent)
    this.set(r + D.CHILD, ino)
    this.set(r + D.HASH, this.nameHash)
    this.set(r + D.LENGTH, this.nameLength)
    this.set(r + D.COOKIE, w[p + I.COOKIE]!)
    this.set(r + D.NEXT, 0)
    this.set(r + D.PREVIOUS, last)
    this.set(r + D.DIRTY, 0)
    this.set(r + D.BUCKET_NEXT, w[bucket]!)
    this.set(bucket, d)
    this.set(last === 0 ? p + I.FIRST : this.at.dentry + last * D.WORDS + D.NEXT, d)
    this.set(p + I.LAST, d)
    this.set(p + I.COOKIE, w[p + I.COOKIE]! + 1)
    this.set(p + I.COUNT, w[p + I.COUNT]! + 1)
    this.dirtyDentry(d)
    return d
  }

  private putName(r: number): boolean {
    const count = (this.nameLength + 3) >> 2
    if (count <= INLINE_NAME_WORDS) {
      for (let i = 0; i < count; i++) this.set(r + D.NAME + i, this.name[i]!)
      return true
    }
    let link = r + D.NAME
    for (let i = 0; i < count; i += OVERFLOW_WORDS) {
      const slot = this.take(Head.DENTRY_FREE, Head.DENTRY_HIGH, this.at.dentry, D.WORDS, this.at.dentries, D.NEXT)
      if (slot === 0) return false
      this.set(link, slot)
      const at = this.at.dentry + slot * D.WORDS
      link = at + O.NEXT
      this.set(link, 0)
      for (let j = 0; j < OVERFLOW_WORDS && i + j < count; j++) this.set(at + O.NAME + j, this.name[i + j]!)
    }
    return true
  }

  private dirtyDentry(d: number): void {
    const r = this.at.dentry + d * D.WORDS
    if (!this.isKept(this.w[r + D.PARENT]!)) return
    this.isForDisk = true
    if (this.w[r + D.DIRTY] !== 0) return
    this.set(r + D.DIRTY, this.w[Head.DIRTY_DENTRIES]!)
    this.set(Head.DIRTY_DENTRIES, d)
  }

  /** Take dentry `d` out of its bucket and its directory. The names are open. */
  private detach(d: number): void {
    const w = this.w
    const at = this.at.dentry
    const r = at + d * D.WORDS
    const parent = w[r + D.PARENT]!
    const p = this.inode(parent)
    this.openInode(p)
    this.loadName(r)
    let link = this.bucketOf(parent)
    while (w[link] !== d) link = at + w[link]! * D.WORDS + D.BUCKET_NEXT
    this.set(link, w[r + D.BUCKET_NEXT]!)
    const next = w[r + D.NEXT]!
    const previous = w[r + D.PREVIOUS]!
    this.set(previous === 0 ? p + I.FIRST : at + previous * D.WORDS + D.NEXT, next)
    this.set(next === 0 ? p + I.LAST : at + next * D.WORDS + D.PREVIOUS, previous)
    this.set(p + I.COUNT, w[p + I.COUNT]! - 1)
    if (!this.isKept(parent)) return this.freeDentry(d)
    // The disk may know this name: keep the slot until a commit has written that it is gone.
    this.set(r + D.LENGTH, w[r + D.LENGTH]! | DentryFlag.GONE)
    this.dirtyDentry(d)
  }

  private loadName(r: number): void {
    this.nameHash = this.w[r + D.HASH]!
  }

  freeDentry(d: number): void {
    const w = this.w
    const r = this.at.dentry + d * D.WORDS
    const length = w[r + D.LENGTH]! & 0xffff
    if (length > INLINE_NAME_WORDS * 4) {
      for (let slot = w[r + D.NAME]!; slot !== 0; ) {
        const next = w[this.at.dentry + slot * D.WORDS + O.NEXT]!
        this.releaseSlot(slot)
        slot = next
      }
    }
    this.releaseSlot(d)
  }

  private releaseSlot(d: number): void {
    const r = this.at.dentry + d * D.WORDS
    this.set(r + D.PARENT, 0)
    this.set(r + D.NEXT, this.w[Head.DENTRY_FREE]!)
    this.set(Head.DENTRY_FREE, d)
  }

  close(handle: number): number {
    this.begin()
    const known = handle > 0 && handle < this.w[Head.HANDLE_HIGH]! && this.handleInode(handle) !== 0
    if (!known) return this.abort(-Errno.BADF)
    this.releaseHandle(handle)
    return this.endAndFree()
  }
  /** Nobody has this handle any more. Inside a change, after which `finishDying` is due. */
  private releaseHandle(handle: number): void {
    const w = this.w
    const h = this.at.handle + handle * H.WORDS
    const ino = w[h + H.INODE]!
    if (w[h + H.FLOCK] !== 0) this.unlockFile(h, ino)
    this.set(h + H.INODE, 0)
    this.set(h + H.NEXT, w[Head.HANDLE_FREE]!)
    this.set(Head.HANDLE_FREE, handle)
    if (ino >= COMPUTED) return
    const r = this.inode(ino)
    this.set(r + I.OPENS, w[r + I.OPENS]! - 1)
    if (w[r + I.OPENS] === 0 && w[r + I.NLINK] === 0) this.set(Head.DYING, ino)
  }
  /** End a change that may have left a file which nothing names or holds. */
  private endAndFree(): number {
    this.finish()
    this.finishDying()
    return this.leave()
  }

  /** End the operation, and free `ino` if nothing names or holds it any more. */
  private endAndDrop(ino: number): number {
    const r = this.inode(ino)
    if (this.w[r + I.NLINK] !== 0 || this.w[r + I.OPENS] !== 0) return this.end()
    this.set(Head.DYING, ino)
    return this.endAndFree()
  }

  /** Free the pages of an unlinked file, a step at a time, so that a kill never leaves more than a step undone. Keeps the lock. */
  private finishDying(): void {
    const w = this.w
    this.fresh()
    for (let ino = w[Head.DYING]!; ino !== 0; ino = w[Head.DYING]!) {
      const r = this.inode(ino)
      const pages = Math.ceil(this.f[(r + I.SIZE) >> 1]! / PAGE)
      this.cut(ino, Math.max(0, pages - STEP_PAGES) * PAGE)
      if (pages <= STEP_PAGES) this.forget(ino)
      this.finish()
    }
  }

  /** Nothing names or holds `ino` any more, and it has no pages. */
  private forget(ino: number): void {
    const r = this.inode(ino)
    this.openInode(r)
    this.set(r + I.MODE, 0)
    this.set(Head.DYING, 0)
    if (this.isKept(ino)) return this.dirtyInode(ino)
    if (this.volumeOf(ino) !== FIRST_VOLUME) this.set(r + I.SAVED, 0)
    this.releaseInode(ino)
  }

  releaseInode(ino: number): void {
    const r = this.inode(ino)
    this.set(r + I.DIRTY, this.w[Head.INODE_FREE]!)
    this.set(Head.INODE_FREE, ino)
  }

  private handleInode(handle: number): number {
    if (handle <= 0 || handle >= this.at.handles) return 0
    return this.w[this.at.handle + handle * H.WORDS]!
  }

  read(handle: number, into: Uint8Array, position: number): number {
    const ino = this.handleInode(handle)
    if (ino === 0) return -Errno.BADF
    const r = this.inode(ino)
    if (this.w[r + I.MODE]! >>> 16 === FileType.DIR) return -Errno.ISDIR
    // The whole range is read again after each fetch, so that it shows one state of the file. That needs all its pages
    // in memory at once. When they push each other out, the read goes on from where it was, page by page.
    let kept = 0
    let furthest = -1
    for (;;) {
      const n = this.consistent(r + I.SEQ, () => this.copyOut(ino, kept === 0 ? into : into.subarray(kept), position + kept))
      if (this.cold < 0) return kept + n
      if (this.cold <= furthest) kept += n
      furthest = Math.max(furthest, this.cold)
      const errno = this.fetch(ino, Math.ceil((position + into.length) / PAGE) - this.cold)
      if (errno < 0) return errno
    }
  }
  /** First page a read or a change found on disk only, or -1. */
  private cold = -1

  private copyOut(ino: number, into: Uint8Array, position: number): number {
    this.cold = -1
    const size = this.readFloat(this.inode(ino) + I.SIZE)
    const length = Math.min(into.length, size - position)
    if (length <= 0) return 0
    let done = 0
    while (done < length) {
      const at = position + done
      const index = Math.floor(at / PAGE)
      const slot = this.slotOf(ino, index, false)
      const page = slot === 0 ? 0 : this.w[slot]!
      if (page < 0) {
        this.cold = index
        return done
      }
      // One copy for as many pages as lie next to each other.
      let span = PAGE - (at % PAGE)
      while (page !== 0 && done + span < length && this.follows(ino, index, page, span + (at % PAGE))) span += PAGE
      const n = Math.min(span, length - done)
      if (page === 0) into.fill(0, done, done + n)
      else {
        const from = (this.at.page + page * PAGE_WORDS) * 4 + (at % PAGE)
        into.set(this.bytes.subarray(from, from + n), done)
        if (this.durable) this.use(page, Math.ceil(((at % PAGE) + n) / PAGE))
      }
      done += n
    }
    return length
  }

  private follows(ino: number, index: number, page: number, offset: number): boolean {
    const step = offset / PAGE
    const slot = this.slotOf(ino, index + step, false)
    return slot !== 0 && this.w[slot]! === page + step
  }

  write(handle: number, from: Uint8Array, position: number): number {
    const most = stepPages(this.at) * PAGE
    if (from.length <= most) return this.writeWithRoom(handle, from, position)
    // As today, a very long write is several changes. A kill can leave a prefix of it.
    let done = 0
    while (done < from.length) {
      const n = this.writeWithRoom(handle, from.subarray(done, done + most), position < 0 ? -1 : position + done)
      if (n < 0) return done > 0 ? done : n
      done += n
    }
    return done
  }

  private writeWithRoom(handle: number, from: Uint8Array, position: number): number {
    return this.withRoom(this.handleInode(handle), () => this.writeStep(handle, from, position))
  }

  /**
   * Try a change again once what it needs is there. A page, inode or name that waits for the disk is not free yet,
   * and a page that was saved can leave memory: with none left, ask the disk Worker, which does both. A page that is
   * only on disk is brought in first. Every try starts from the beginning, since the file may have changed.
   */
  private withRoom(ino: number, change: () => number): number {
    let tries = 0
    let fetched = 0
    for (;;) {
      const result = change()
      if (result === COLD && fetched < COLD_TRIES) {
        fetched++
        const errno = this.fetch(ino, 1)
        if (errno < 0) return errno
        continue
      }
      const crowded = result === COLD || (result === -Errno.NOSPC && this.durable && !this.isVolumeFull)
      if (!crowded) return result
      if (++tries > ROOM_TRIES) return -Errno.NOSPC
      fetched = 0
      if (this.isStillFull()) return 0 - load(this.w, Head.FULL)
      const errno = this.onSync()
      if (errno < 0) return errno
    }
  }

  /**
   * There is no room for more than what is unsaved now, so nothing may be added. The call then asks the disk Worker to
   * look again, like one that finds no free page, and gets its answer. Calls that take something away just go on.
   */
  private isDiskFull(): boolean {
    return load(this.w, Head.FULL) !== 0
  }
  /** The disk has no room, and that is where this inode is. */
  private lacksRoom(ino: number): boolean {
    return this.isDiskFull() && this.volumeOf(ino) === FIRST_VOLUME
  }
  /** Nothing has changed since the disk Worker found it full, so it need not look again. It does so by itself now and then. */
  private isStillFull(): boolean {
    return this.isDiskFull() && load(this.w, Head.COMMITTING) === 0 && this.w[Head.FULL_AT] === this.w[Head.CHANGES]
  }

  /** Bring `count` pages from `cold` on into memory. */
  private fetch(ino: number, count: number): number {
    return this.loader ? this.loader.load(ino, this.cold, count) : -Errno.IO
  }

  private writeStep(handle: number, all: Uint8Array, position: number): number {
    const ino = this.handleInode(handle)
    if (ino === 0) return -Errno.BADF
    if (all.length === 0) return 0
    this.begin()
    if (this.lacksRoom(ino)) return this.abort(-Errno.NOSPC)
    this.plan(Math.ceil(all.length / PAGE))
    const r = this.inode(ino)
    const flags = this.w[this.at.handle + handle * H.WORDS + H.FLAGS]!
    const size = this.f[(r + I.SIZE) >> 1]!
    const start = position < 0 || (flags & OpenFlag.APPEND) !== 0 ? size : position
    const from = cutToFit(all, start)
    if (from.length === 0) return this.abort(-Errno.FBIG)
    this.openInode(r)
    const errno = (start > size ? this.clearPastEnd(ino, size, start) : 0) || this.copyIn(ino, from, start, size)
    if (errno !== 0) return this.abort(errno)
    this.freeReplaced()
    if (start + from.length > size) this.setFloat(r + I.SIZE, start + from.length)
    this.touch(ino, Date.now())
    this.end()
    return from.length
  }

  /**
   * Within one page the bytes change in place, with one copy. Over several, each page is a new one, so a
   * writer that is cut short leaves the old contents whole.
   */
  private copyIn(ino: number, from: Uint8Array, start: number, size: number): number {
    const first = Math.floor(start / PAGE)
    const last = Math.floor((start + from.length - 1) / PAGE)
    let runPage = 0
    let runFrom = 0
    let runAt = 0
    let runLength = 0
    for (let index = first; index <= last; index++) {
      const slot = this.slotOf(ino, index, true)
      if (slot === 0) return -Errno.NOSPC
      const old = this.w[slot]!
      const offset = index === first ? start % PAGE : 0
      const at = index * PAGE + offset - start
      const n = Math.min(PAGE - offset, from.length - at)
      const whole = offset === 0 && (n === PAGE || index * PAGE + n >= size)
      // What is replaced entirely need not be fetched first.
      if (old < 0 && !whole) {
        this.cold = index
        return COLD
      }
      const page = this.pageFor(ino, index, slot, old, first === last, whole)
      if (page === 0) return -Errno.NOSPC
      const to = (this.at.page + page * PAGE_WORDS) * 4 + offset
      if (runLength > 0 && page === runPage + 1 && to === runAt + runLength) {
        runLength += n
      } else {
        if (runLength > 0) this.bytes.set(from.subarray(runFrom, runFrom + runLength), runAt)
        runFrom = at
        runAt = to
        runLength = n
      }
      runPage = page
      this.dirtyPage(page)
    }
    if (runLength > 0) this.bytes.set(runFrom === 0 && runLength === from.length ? from : from.subarray(runFrom, runFrom + runLength), runAt)
    return 0
  }

  /**
   * Bytes past the end of a file mean nothing: a write that was cut short may have left some there. So a
   * file that grows past `size` without writing right behind it clears the rest of its last page first.
   */
  private clearPastEnd(ino: number, size: number, until: number): number {
    const within = size % PAGE
    const index = Math.floor(size / PAGE)
    const slot = within === 0 ? 0 : this.slotOf(ino, index, false)
    const old = slot === 0 ? 0 : this.w[slot]!
    if (old === 0) return 0
    if (old < 0) {
      this.cold = index
      return COLD
    }
    const page = this.pageFor(ino, index, slot, old, true, false)
    if (page === 0) return -Errno.NOSPC
    const at = (this.at.page + page * PAGE_WORDS) * 4
    this.bytes.fill(0, at + within, at + Math.min(PAGE, within + until - size))
    // The disk may still have the bytes the file had here before it was cut.
    this.dirtyPage(page)
    return 0
  }

  /** A page to write into: the old one when it may change in place, else a new one with what must be kept. */
  private pageFor(ino: number, index: number, slot: number, old: number, single: boolean, whole: boolean): number {
    if (old > 0 && single && (this.w[this.at.pageTable + old * P.WORDS + P.STATE]! & PageState.FROZEN) === 0) {
      this.use(old, 1)
      return old
    }
    const page = this.newPage(ino, index)
    if (page === 0) return 0
    if (!whole) {
      const to = this.at.page + page * PAGE_WORDS
      if (old > 0) this.w.copyWithin(to, this.at.page + old * PAGE_WORDS, this.at.page + (old + 1) * PAGE_WORDS)
      else this.w.fill(0, to, to + PAGE_WORDS)
    }
    this.set(slot, page)
    if (old > 0 && single) this.use(page, 1)
    if (old > 0) this.replaced.push(old)
    return page
  }
  /**
   * Pages this change has put new ones in place of. They are freed when it needs no more new pages: one that
   * was taken again at once would be overwritten, and undoing the change would bring it back.
   */
  private readonly replaced: number[] = []
  private freeReplaced(): void {
    // The last one freed is the first one taken: like this, pages that lay in a row do so again.
    for (let i = this.replaced.length - 1; i >= 0; i--) this.freePage(this.replaced[i]!)
    this.replaced.length = 0
  }

  size(handle: number): number {
    const ino = this.handleInode(handle)
    if (ino === 0) return -Errno.BADF
    if (ino >= COMPUTED) return 0
    const r = this.inode(ino)
    let size = 0
    this.consistent(r + I.SEQ, () => {
      size = this.readFloat(r + I.SIZE)
      return 0
    })
    return size
  }

  truncate(handle: number, size: number): number {
    const ino = this.handleInode(handle)
    if (ino === 0) return -Errno.BADF
    if (size > SIZE_MOST) return -Errno.FBIG
    // As on Linux, where it is allowed and changes nothing.
    if (ino >= COMPUTED) return 0
    return this.withRoom(ino, () => this.truncateStep(ino, size))
  }

  private truncateStep(ino: number, size: number): number {
    const r = this.inode(ino)
    this.begin()
    if (size > this.f[(r + I.SIZE) >> 1]! && this.lacksRoom(ino)) return this.abort(-Errno.NOSPC)
    // Freeing many pages takes several steps; each leaves a shorter, whole file.
    while (Math.ceil(this.f[(r + I.SIZE) >> 1]! / PAGE) - Math.ceil(size / PAGE) > STEP_PAGES) {
      this.cut(ino, (Math.ceil(this.f[(r + I.SIZE) >> 1]! / PAGE) - STEP_PAGES) * PAGE)
      this.end()
      this.begin()
    }
    const errno = this.cut(ino, size)
    if (errno !== 0) return this.abort(errno)
    return this.end()
  }

  /** Set the size of a file, and free at most `STEP_PAGES` pages past it. */
  private cut(ino: number, size: number): number {
    const r = this.inode(ino)
    const old = this.f[(r + I.SIZE) >> 1]!
    this.openInode(r)
    const keep = Math.ceil(size / PAGE)
    if (keep < this.w[r + I.CUT]! && this.isKept(ino)) this.set(r + I.CUT, keep)
    for (let index = Math.ceil(old / PAGE) - 1; index >= keep; index--) {
      const slot = this.slotOf(ino, index, false)
      const page = slot === 0 ? 0 : this.w[slot]!
      if (page !== 0) this.set(slot, 0)
      if (page > 0) this.freePage(page)
    }
    this.dropMaps(r, keep)
    const errno = size > old ? this.clearPastEnd(ino, old, size) : 0
    if (errno !== 0) return errno
    this.freeReplaced()
    this.setFloat(r + I.SIZE, size)
    // Nobody needs contents any more that are still to come.
    if (size === 0 && this.w[r + I.AUX]! < 0) this.set(r + I.AUX, 0)
    this.touch(ino, Date.now())
    return 0
  }

  /** Free map pages once no page they could name is left. */
  private dropMaps(r: number, keep: number): void {
    const w = this.w
    const double = w[r + I.DOUBLE]!
    if (double > 0) {
      const from = Math.max(0, Math.ceil((keep - DIRECT_PAGES - PAGE_WORDS) / PAGE_WORDS))
      for (let i = from; i < PAGE_WORDS; i++) {
        const slot = this.at.page + double * PAGE_WORDS + i
        const page = w[slot]!
        if (page === 0) continue
        this.set(slot, 0)
        this.freePage(page)
      }
      if (keep <= DIRECT_PAGES + PAGE_WORDS) {
        this.set(r + I.DOUBLE, 0)
        this.freePage(double)
      }
    }
    if (keep <= DIRECT_PAGES && w[r + I.INDIRECT]! > 0) {
      this.freePage(w[r + I.INDIRECT]!)
      this.set(r + I.INDIRECT, 0)
    }
  }

  stat(dir: number, path: string, follow: boolean, out: Stat): number {
    // Both sequences: the names, then the inode they lead to.
    return this.consistent(Head.NAMES, () => {
      const ino = this.walk(dir, path, 0, path.length, follow, 0)
      if (ino < 0) return ino
      return ino >= COMPUTED ? this.computed!.stat(ino, out) : this.statInode(ino, out)
    })
  }

  private statInode(ino: number, out: Stat): number {
    const seq = this.inode(ino) + I.SEQ
    if (this.readMode === ReadMode.LOCK) return this.fill(ino, out)
    const before = load(this.w, seq)
    if ((before & 1) !== 0 || this.fill(ino, out) === TORN) return TORN
    store(this.fence, 0, 0)
    return load(this.w, seq) === before ? 0 : TORN
  }

  fstat(handle: number, out: Stat): number {
    const ino = this.handleInode(handle)
    if (ino === 0) return -Errno.BADF
    if (ino >= COMPUTED) return this.computed!.stat(ino, out)
    return this.consistent(this.inode(ino) + I.SEQ, () => this.fill(ino, out))
  }

  inoOf(handle: number): number {
    return this.handleInode(handle) || -Errno.BADF
  }

  readdir(handle: number, cookie: number, sink: DirSink): number {
    const w = this.w
    const ino = this.handleInode(handle)
    if (ino === 0) return -Errno.BADF
    if (!this.isDirectory(ino)) return -Errno.NOTDIR
    if (this.isComputed(ino)) return this.computed!.list(ino, cookie, sink)
    const r = this.inode(ino)
    if (cookie < 1 && !sink(".", ino, FileType.DIR, 1)) return 0
    if (cookie < 2 && !sink("..", w[r + I.PARENT]!, FileType.DIR, 2)) return 0
    // Copy a batch in one consistent read, then hand it out: the sink may write guest memory.
    let after = Math.max(cookie, 2)
    const hint = this.at.handle + handle * H.WORDS + H.DIR_AT
    for (;;) {
      const batch: { name: string; ino: number; type: number; cookie: number; d: number }[] = []
      this.consistent(r + I.SEQ, () => {
        batch.length = 0
        let d = this.entryAfter(r, ino, after, w[hint]!)
        while (d > 0 && batch.length < 64) {
          const e = this.at.dentry + d * D.WORDS
          const child = w[e + D.CHILD]!
          batch.push({ name: this.nameOf(d), ino: child, type: w[this.inode(child) + I.MODE]! >>> 16, cookie: w[e + D.COOKIE]!, d })
          d = w[e + D.NEXT]!
        }
        return d === TORN ? TORN : 0
      })
      if (batch.length === 0) return 0
      for (const e of batch) {
        if (!sink(e.name, e.ino, e.type, e.cookie)) return 0
        after = e.cookie
        store(w, hint, e.d)
      }
    }
  }

  /** First entry past `cookie`: from the hint when it still is in this directory, else from the start. */
  private entryAfter(r: number, ino: number, cookie: number, hint: number): number {
    const w = this.w
    let d = w[r + I.FIRST]!
    if (hint > 0) {
      const h = this.at.dentry + hint * D.WORDS
      const live = w[h + D.PARENT]! === ino && (w[h + D.LENGTH]! & DentryFlag.GONE) === 0
      if (live && w[h + D.COOKIE]! <= cookie) d = hint
    }
    let steps = 0
    while (d > 0 && w[this.at.dentry + d * D.WORDS + D.COOKIE]! <= cookie) {
      d = w[this.at.dentry + d * D.WORDS + D.NEXT]!
      if (++steps > this.at.dentries) return TORN
    }
    return d
  }

  mkdir(dir: number, path: string, mode: number): number {
    const result = this.mkdirStep(dir, path, mode)
    if (result !== -Errno.NOSPC || !this.durable) return result
    return this.withRoom(0, () => this.mkdirStep(dir, path, mode))
  }
  private mkdirStep(dir: number, path: string, mode: number): number {
    this.begin()
    const parent = this.parentOf(dir, path)
    if (parent < 0) return this.abort(parent)
    if (this.leafIsDots(path)) return this.abort(-Errno.EXIST)
    const there = this.leaf(parent, path, Errno.EXIST)
    if (there !== 0) return this.abort(there < 0 ? there : -Errno.EXIST)
    const ino = this.add(parent, FileType.DIR, mode & 0o1777)
    return ino < 0 ? this.abort(ino) : this.end()
  }

  unlink(dir: number, path: string): number {
    return this.removeName(dir, path, false)
  }

  rmdir(dir: number, path: string): number {
    return this.removeName(dir, path, true)
  }

  private removeName(dir: number, path: string, directory: boolean): number {
    const w = this.w
    this.begin()
    const parent = this.parentOf(dir, path)
    if (parent < 0) return this.abort(parent)
    if (this.leafIsDots(path)) return this.abort(this.keepsDots(directory))
    const d = this.leaf(parent, path, Errno.PERM)
    if (d <= 0) return this.abort(d || -Errno.NOENT)
    if (!this.mayChange(parent)) return this.abort(-Errno.ACCES)
    const ino = w[this.at.dentry + d * D.WORDS + D.CHILD]!
    const isDirectory = w[this.inode(ino) + I.MODE]! >>> 16 === FileType.DIR
    if (isDirectory && !directory) return this.abort(-Errno.ISDIR)
    if (!isDirectory && directory) return this.abort(-Errno.NOTDIR)
    if (this.isMountPoint(parent, ino)) return this.abort(-Errno.BUSY)
    if (isDirectory && w[this.inode(ino) + I.COUNT]! > 0) return this.abort(-Errno.NOTEMPTY)
    this.openNames()
    this.openMoved()
    this.detach(d)
    const now = Date.now()
    this.unlinked(parent, ino, now)
    this.touch(parent, now)
    return this.endAndDrop(ino)
  }

  /** A name leads into another volume only where that one is mounted. */
  private isMountPoint(parent: number, child: number): boolean {
    return this.volumeOf(parent) !== this.volumeOf(child)
  }

  /** `parent` lost a name of `ino`. */
  private unlinked(parent: number, ino: number, now: number): void {
    const w = this.w
    const r = this.inode(ino)
    this.openInode(r)
    if (w[r + I.MODE]! >>> 16 === FileType.DIR) {
      this.set(r + I.NLINK, 0)
      const p = this.inode(parent)
      this.set(p + I.NLINK, w[p + I.NLINK]! - 1)
    } else {
      this.set(r + I.NLINK, w[r + I.NLINK]! - 1)
    }
    this.setFloat(r + I.CTIME, now)
    this.dirtyInode(ino)
  }

  rename(fromDir: number, from: string, toDir: number, to: string): number {
    const result = this.renameStep(fromDir, from, toDir, to)
    if (result !== -Errno.NOSPC || !this.durable) return result
    return this.withRoom(0, () => this.renameStep(fromDir, from, toDir, to))
  }
  private renameStep(fromDir: number, from: string, toDir: number, to: string): number {
    const w = this.w
    const at = this.at.dentry
    this.begin()
    const source = this.parentOf(fromDir, from)
    if (source < 0) return this.abort(source)
    const isDots = this.leafIsDots(from)
    const d = isDots ? 0 : this.leaf(source, from, Errno.PERM)
    const target = this.parentOf(toDir, to)
    if (target < 0) return this.abort(target)
    if (this.isApart(source, target)) return this.abort(-Errno.XDEV)
    if (isDots || this.leafIsDots(to)) return this.abort(-Errno.BUSY)
    if (this.isComputed(source)) return this.abort(d === -Errno.PERM ? this.leaf(target, to, Errno.PERM) : d)
    if (d === 0) return this.abort(-Errno.NOENT)
    const ino = w[at + d * D.WORDS + D.CHILD]!
    if (this.isMountPoint(source, ino)) return this.abort(-Errno.BUSY)
    const isDirectory = w[this.inode(ino) + I.MODE]! >>> 16 === FileType.DIR
    for (let up = target; isDirectory && up !== ROOT_INO; up = w[this.inode(up) + I.PARENT]!) if (up === ino) return this.abort(-Errno.INVAL)
    this.pack(to, this.leafFrom, this.leafTo)
    const over = this.find(target)
    const old = over === 0 ? 0 : w[at + over * D.WORDS + D.CHILD]!
    if (old === ino) return this.abort(0)
    if (old !== 0 && this.isMountPoint(target, old)) return this.abort(-Errno.BUSY)
    if (old !== 0) {
      const oldIsDirectory = w[this.inode(old) + I.MODE]! >>> 16 === FileType.DIR
      if (oldIsDirectory && !isDirectory) return this.abort(-Errno.ISDIR)
      if (!oldIsDirectory && isDirectory) return this.abort(-Errno.NOTDIR)
      if (oldIsDirectory && w[this.inode(old) + I.COUNT]! > 0) return this.abort(-Errno.NOTEMPTY)
    }
    const refused = this.mayChange(source) ? this.refuseNew(target) : -Errno.ACCES
    if (refused !== 0) return this.abort(refused)
    this.openNames()
    this.openMoved()
    this.detach(d)
    if (over !== 0) this.detach(over)
    this.pack(to, this.leafFrom, this.leafTo)
    if (this.attach(target, ino) === 0) return this.abort(-Errno.NOSPC)
    const now = Date.now()
    const r = this.inode(ino)
    this.openInode(r)
    this.setFloat(r + I.CTIME, now)
    this.dirtyInode(ino)
    if (isDirectory && source !== target) {
      this.set(r + I.PARENT, target)
      this.set(this.inode(source) + I.NLINK, w[this.inode(source) + I.NLINK]! - 1)
      this.set(this.inode(target) + I.NLINK, w[this.inode(target) + I.NLINK]! + 1)
    }
    this.touch(source, now)
    if (target !== source) this.touch(target, now)
    if (old === 0) return this.end()
    this.unlinked(target, old, now)
    return this.endAndDrop(old)
  }

  /** Two directories are in different volumes. All that is computed is in one. */
  private isApart(one: number, other: number): boolean {
    if (this.isComputed(one) || this.isComputed(other)) return this.isComputed(one) !== this.isComputed(other)
    return this.volumeOf(one) !== this.volumeOf(other)
  }

  link(fromDir: number, from: string, toDir: number, to: string): number {
    const result = this.linkStep(fromDir, from, toDir, to)
    if (result !== -Errno.NOSPC || !this.durable) return result
    return this.withRoom(0, () => this.linkStep(fromDir, from, toDir, to))
  }
  private linkStep(fromDir: number, from: string, toDir: number, to: string): number {
    this.begin()
    const ino = this.walk(fromDir, from, 0, from.length, false, 0)
    if (ino < 0) return this.abort(ino)
    const parent = this.parentOf(toDir, to)
    if (parent < 0) return this.abort(parent)
    if (this.leafIsDots(to)) return this.abort(-Errno.EXIST)
    const there = this.leaf(parent, to, Errno.EXIST)
    if (there !== 0) return this.abort(there < 0 ? there : -Errno.EXIST)
    if (ino >= COMPUTED || this.volumeOf(ino) !== this.volumeOf(parent)) return this.abort(-Errno.XDEV)
    const refused = this.refuseNew(parent)
    if (refused !== 0) return this.abort(refused)
    const r = this.inode(ino)
    if (this.w[r + I.MODE]! >>> 16 === FileType.DIR) return this.abort(-Errno.PERM)
    if (this.lacksRoom(parent)) return this.abort(-Errno.NOSPC)
    this.openNames()
    if (this.attach(parent, ino) === 0) return this.abort(-Errno.NOSPC)
    const now = Date.now()
    this.openInode(r)
    this.set(r + I.NLINK, this.w[r + I.NLINK]! + 1)
    this.setFloat(r + I.CTIME, now)
    this.dirtyInode(ino)
    this.touch(parent, now)
    return this.end()
  }

  symlink(target: string, dir: number, path: string): number {
    if (target.length > PAGE) return -Errno.INVAL
    return this.withRoom(0, () => this.symlinkStep(target, dir, path))
  }

  private symlinkStep(target: string, dir: number, path: string): number {
    this.begin()
    const parent = this.parentOf(dir, path)
    if (parent < 0) return this.abort(parent)
    if (this.leafIsDots(path)) return this.abort(-Errno.EXIST)
    const there = this.leaf(parent, path, Errno.EXIST)
    if (there !== 0) return this.abort(there < 0 ? there : -Errno.EXIST)
    const ino = this.add(parent, FileType.LINK, 0o777)
    if (ino < 0) return this.abort(ino)
    const page = this.newPage(ino, 0)
    if (page === 0) return this.abort(-Errno.NOSPC)
    const at = (this.at.page + page * PAGE_WORDS) * 4
    for (let i = 0; i < target.length; i++) this.bytes[at + i] = target.charCodeAt(i)
    const r = this.inode(ino)
    this.set(r + I.DIRECT, page)
    this.setFloat(r + I.SIZE, target.length)
    this.dirtyPage(page)
    return this.end()
  }

  readlink(dir: number, path: string): string | number {
    let text = ""
    const result = this.consistent(Head.NAMES, () => {
      const ino = this.walk(dir, path, 0, path.length, false, 0)
      if (ino < 0) return ino
      if (ino >= COMPUTED) return this.computedText(ino, (computed) => void (text = computed))
      if (this.w[this.inode(ino) + I.MODE]! >>> 16 !== FileType.LINK) return -Errno.INVAL
      text = this.linkText(ino)
      return 0
    })
    return result < 0 ? result : text
  }

  private computedText(ino: number, use: (text: string) => void): number {
    const computed = this.computed!
    if (computed.typeOf(ino) !== FileType.LINK) return -Errno.INVAL
    const text = computed.linkText(ino)
    if (typeof text === "number") return text
    use(text)
    return 0
  }

  utimes(handle: number, atime: number, mtime: number): number {
    const ino = this.handleInode(handle)
    if (ino === 0) return -Errno.BADF
    if (ino >= COMPUTED) return -Errno.PERM
    this.begin()
    const r = this.inode(ino)
    this.openInode(r)
    if (atime === atime) this.setFloat(r + I.ATIME, atime)
    if (mtime === mtime) this.setFloat(r + I.MTIME, mtime)
    this.setFloat(r + I.CTIME, Date.now())
    this.dirtyInode(ino)
    return this.end()
  }

  chmod(dir: number, path: string, mode: number): number {
    this.begin()
    const ino = this.walk(dir, path, 0, path.length, true, 0)
    if (ino < 0 || ino >= COMPUTED) return this.abort(ino < 0 ? ino : -Errno.PERM)
    const r = this.inode(ino)
    if (this.uid !== 0 && this.uid !== this.w[r + I.UID]) return this.abort(-Errno.PERM)
    const old = this.w[r + I.MODE]!
    this.openInode(r)
    if (old >>> 16 === FileType.DIR && ((old ^ mode) & SEARCH_BITS) !== 0) this.openMoved()
    this.set(r + I.MODE, (old & ~PERMISSIONS) | (mode & PERMISSIONS))
    this.setFloat(r + I.CTIME, Date.now())
    this.dirtyInode(ino)
    return this.end()
  }
  chown(dir: number, path: string, uid: number, gid: number): number {
    this.begin()
    const ino = this.walk(dir, path, 0, path.length, true, 0)
    if (ino < 0) return this.abort(ino)
    if (this.uid !== 0 || ino >= COMPUTED) return this.abort(-Errno.PERM)
    const r = this.inode(ino)
    this.openInode(r)
    if (this.w[r + I.MODE]! >>> 16 === FileType.DIR) this.openMoved()
    this.set(r + I.UID, uid)
    this.set(r + I.GID, gid)
    this.setFloat(r + I.CTIME, Date.now())
    this.dirtyInode(ino)
    return this.end()
  }

  flock(handle: number, kind: number): number {
    const ino = this.handleInode(handle)
    if (ino === 0) return -Errno.BADF
    if (ino >= COMPUTED) return -Errno.NOTSUP
    this.begin()
    const h = this.at.handle + handle * H.WORDS
    const word = this.inode(ino) + I.FLOCK
    const had = this.w[h + H.FLOCK]!
    if (had !== 0) this.unlockFile(h, ino)
    const holders = this.w[word]!
    const refused = (kind === LockKind.SHARED && holders < 0) || (kind === LockKind.EXCLUSIVE && holders !== 0)
    // A refused change keeps the lock it had: undoing brings it back.
    if (refused) return this.abort(-Errno.AGAIN)
    if (kind !== LockKind.UNLOCK) {
      this.set(word, kind === LockKind.SHARED ? holders + 1 : -1)
      this.set(h + H.FLOCK, kind)
    }
    return this.end()
  }

  /** The `flock` word that the current change released, for `end` to wake its waiters. */
  private released = 0
  private unlockFile(h: number, ino: number): void {
    const word = this.inode(ino) + I.FLOCK
    this.released = word
    this.set(word, this.w[h + H.FLOCK] === LockKind.EXCLUSIVE ? 0 : this.w[word]! - 1)
    this.set(h + H.FLOCK, 0)
  }

  sync(): number {
    return this.durable && !this.isClean() ? this.onSync() : 0
  }

  /**
   * Ask for a commit of everything finished so far. `BLOCK` in the lab's terms: the call is done once
   * `Head.SYNC_DONE` has reached the ticket. Every caller that waits is served by one flush.
   */
  askSync(): number {
    const w = this.w
    const ticket = Atomics.add(w, Head.SYNC_WANT, 1) + 1
    Atomics.store(w, Head.DISK_IDLE, DiskState.AWAKE)
    Atomics.add(w, Head.DISK_WAKE, 1)
    Atomics.notify(w, Head.DISK_WAKE)
    return ticket
  }
  /** Stop this Worker until the disk has answered. */
  waitSync(ticket: number): number {
    const w = this.w
    for (;;) {
      const done = load(w, Head.SYNC_DONE)
      if (load(w, Head.DISK_GONE) !== 0 || done - ticket >= 0) return 0 - load(w, Head.SYNC_ERRNO)
      Atomics.wait(w, Head.SYNC_DONE, done)
    }
  }

  /** True when every finished change is on the disk already. */
  isClean(): boolean {
    const w = this.w
    this.enter()
    const clean = w[Head.SYNC_ERRNO] === 0 && w[Head.COMMITTING] === 0 && w[Head.DIRTY_INODES] === END && w[Head.DIRTY_DENTRIES] === END && w[Head.DIRTY_PAGES] === END
    this.lock.drop()
    return clean
  }

  // ---- After a kill ----

  /** Mounting: give `child` a name in `parent` that the disk already has, with the cookie it had. */
  restoreEntry(parent: number, child: number, name: Uint8Array, cookie: number): void {
    const text = String.fromCharCode(...name)
    this.begin()
    this.pack(text, 0, text.length)
    this.set(this.inode(parent) + I.COOKIE, cookie)
    const d = this.attach(parent, child)
    if (d === 0) throw new Error("the volume has more names than the table")
    this.set(this.at.dentry + d * D.WORDS + D.LENGTH, name.length | DentryFlag.SAVED)
    this.end()
  }

  /**
   * Stop Worker `gone` from changing anything ever again, and close what it had open. Needs no proof that it
   * has stopped running: it cannot be inside a change while we hold the lock, and it cannot win the lock
   * afterwards. Call `terminate()` any time later. Its number is free again only when the Worker is gone.
   */
  retire(gone: number): void {
    this.enter()
    this.lock.retire(gone)
    this.leave()
    this.closeAllOf(gone)
  }

  /**
   * Worker `gone` stopped by itself, perhaps inside a change, and is proven stopped. Undo what it left half
   * done, then close what it had open. Returns how many words were put back, or minus the number of a change
   * that was already finished.
   */
  recover(gone: number): number {
    const w = this.w
    let undone = 0
    if (this.lock.holder === gone) {
      undone = settle(this.all, this.at)
      // Take the dead Worker's lock over instead of opening it: its file may still be half freed.
      this.lock.takeOver()
      Atomics.add(w, Head.RECOVERIES, 1)
    } else this.enter()
    this.finishDying()
    this.leave()
    this.closeAllOf(gone)
    return undone
  }

  /**
   * A call of this Worker threw, as with a full stack: undo what it had begun and let the others in. Whoever
   * catches the throw calls it. A program that catches it by itself is covered by `enter`.
   */
  rollback(): number {
    if (!this.lock.held()) return 0
    const undone = this.repair()
    this.leave()
    return undone
  }

  private closeAllOf(gone: number): void {
    const w = this.w
    for (let handle = 1; handle < load(w, Head.HANDLE_HIGH); handle++) {
      const h = this.at.handle + handle * H.WORDS
      if (w[h + H.INODE]! !== 0 && w[h + H.OWNER]! === gone) this.close(handle)
    }
  }
}
