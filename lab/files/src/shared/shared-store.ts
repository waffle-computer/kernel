import { ALONE, Change, OF_OPEN_FILES, type Witness } from "./witness.ts"
import { DirSink, Errno, FileType, LockKind, OpenFlag, ROOT_INO, SOURCE_WORDS, Stat, Store, Time } from "../store.ts"
import { highOf, lowOf, putNs, TIME_NOW } from "../time.ts"
import type { ComputedFiles } from "./computed.ts"
import {
  BUCKET_NAMES, COLD_MAP, COMPUTED, DentryField as D, DentryFlag, DIRECT_PAGES, DiskState, END, FIRST_VOLUME, HandleField as H, Head, INLINE_NAME_WORDS, InodeField as I, Layout,
  fileAt, FIRST_COOKIE, HAS_SOURCE, LAST_COOKIE, LAST_FILE, LONG_COPY, LONGEST_NAME, LONGEST_PATH, MapPage, MEMORY_SHARE, ModeFlag, MOST_LINK_TEXT, MountField, OVERFLOW_WORDS,
  OverflowField as O, PAGE, PAGE_WORDS, PageField as P, PageState, PERMISSIONS, PLACES_LOST_LEAST, ROOM_TRIES, STEP_LOOKS, STEP_PAGES, UNDO_PAIRS, WRITE_PAGES,
} from "./layout.ts"
import { SharedLock } from "./lock.ts"
import { mountRow } from "./mounts.ts"
import { sleep } from "./sleep.ts"
import { closeSequences, settle, undoAll } from "./undo.ts"

/** What programs and others hear of `AUX`. The number of a slot means nothing outside. */
function auxOf(type: number, aux: number): number {
  if (type === FileType.DIR) return 0
  return type === FileType.FILE && aux !== 0 ? HAS_SOURCE : aux
}

/** A reader met a half-made change: read again. Never an errno. */
const TORN = -100_000
/** A change needs the page in `cold`, which is only on disk. Never an errno. */
const COLD = -100_001
/** A path needs the names of the directory in `absent`, which are only on disk. Never an errno. */
const NAMELESS = -100_002
/** Nobody has this name, in a directory where that is not the last word: see `ModeFlag`. Never an errno. */
export const UNKNOWN = -100_003
/**
 * One call asks for this many directories. More means that the names it needs do not fit in memory together, and that
 * each one it gets pushes out another.
 */
const NAME_TRIES = 4096
/** A step of a longer change is done, and the lock is free. Go on with the next one. Never an errno. */
export const MORE = -100_005
/** A change needs at most three cold pages. When they do not come together, unsaved pages leave them no room. */
const COLD_TRIES = 8
const LOOP_MAX = 40
/** A new directory's first and last name, where others keep a time. */
const NO_NAMES = new Int32Array(2)
/** Permission bits of one of owner, group and others. */
const May = { READ: 4, WRITE: 2, SEARCH: 1 } as const
const SEARCH_BITS = 0o111
/** Bytes of a file. Its page map has no place for more. */
export const SIZE_MOST = (DIRECT_PAGES + PAGE_WORDS + PAGE_WORDS * PAGE_WORDS) * PAGE
/** What of `from` still fits into a file at `start`. */
export const cutToFit = (from: Uint8Array, start: number): Uint8Array =>
  start + from.length <= SIZE_MOST ? from : from.subarray(0, Math.max(0, SIZE_MOST - start))
const TRIES_BEFORE_LOCK = 64
/** How many maps the files in memory have. */
const ALL_MAPS = mountRow(FIRST_VOLUME) + MountField.MAPS
const load = Atomics.load
const store = Atomics.store

/**
 * Changes leave this many pages free, so that a page that is only on disk always finds room, even when all others are
 * unsaved and the disk is full. A change needs at most three of them at once.
 */
const keptForLoads = (at: Layout): number => Math.max(4, at.pages >> 6)

/** One write step may take this many pages. It is half of what can be made free at any time. */
export const stepPages = (at: Layout): number => Math.min(WRITE_PAGES, at.pages >> 4)
/**
 * A sixteenth of all pages is only for programs that need few. One that has taken more than `modest` since the last
 * commit, or wants more than that at once, leaves them. Or a program that streams would make all others wait for the disk.
 */
const setAside = (at: Layout): number => at.pages >> 4
const modest = (at: Layout): number => Math.max(4, at.pages >> 6)
/** What the saved volume leaves to those in memory: one step of a write, with its maps. A disk that takes nothing must not stop them. */
const keptForMemory = (at: Layout, volume: number): number => (volume === FIRST_VOLUME ? stepPages(at) + 3 : 0)
/** Free pages that let one step of a long write go on, with its maps. */
const roomForStep = (at: Layout, volume: number): number => keptForLoads(at) + setAside(at) + stepPages(at) + 3 + keptForMemory(at, volume)

/** First page whose number stands in the same map page as that of page `index`. */
function firstOfMap(index: number): number {
  const rest = index - DIRECT_PAGES
  return rest < 0 ? 0 : DIRECT_PAGES + rest - (rest % PAGE_WORDS)
}

/** What an open file with these flags lets its user do. */
const wanted = (flags: number): number => ((flags & OpenFlag.READ) !== 0 ? May.READ : 0) | ((flags & (OpenFlag.WRITE | OpenFlag.TRUNC)) !== 0 ? May.WRITE : 0)
/** Whether anybody is told that it is opened and closed. */
const isNoted = (flags: number): boolean => (flags & (OpenFlag.PATH | OpenFlag.QUIET)) === 0
/** What it is called on Linux when times are set, depending on which of them. */
function timesChange(atime: bigint | undefined, mtime: bigint | undefined): Change {
  if (atime !== undefined && mtime !== undefined) return Change.ATTRIBUTES
  return atime !== undefined ? Change.READ : Change.WRITTEN
}

export const ReadMode = { SEQUENCE: "sequence", LOCK: "lock" } as const
export type ReadMode = (typeof ReadMode)[keyof typeof ReadMode]

/** What a cold page needs: someone who can read the disk. */
export interface PageLoader {
  /** Bring pages of an inode into memory. 0, or -errno. */
  load(ino: number, firstPage: number, count: number): number
  /** Bring the names of a directory into memory, with the inodes they lead to. 0, or -errno. */
  names(directory: number): number
  /** Let so many pages be free, for a file of a volume in memory. 0, or -errno. Without it, only a commit makes room. */
  room?(pages: number): number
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
  /** Whoever hears of changes. Every Worker that changes files needs one as soon as a file is watched. */
  witness: Witness | undefined
  private isTold = false
  retries = 0
  private readonly f: Float64Array
  private namesOpen = false
  /** This change made readers wait. */
  private isReadersWait = false
  /** The disk has to hear of what was changed since the lock was taken. */
  private isForDisk = false
  /** The disk Worker should make room, or has places to give back, for files in memory. */
  private isForRoom = false
  /** There may be files to free once the lock is given back. */
  mayReap = false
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
    w[Head.NEXT_FILE] = ROOT_INO + 1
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
    w[root + I.COOKIE] = FIRST_COOKIE
    w[root + I.FILE] = ROOT_INO
    const now = Date.now()
    for (const time of [root + I.ATIME, root + I.MTIME, root + I.CTIME, Head.LATEST]) w.set([lowOf(now), highOf(now)], time)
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
    this.mayReap = true
    // The change may have been over, and only the disk not told yet.
    if (this.durable) this.tellDisk()
    return undone
  }

  private begin(): void {
    this.enter()
    this.isForDisk = false
    this.isForRoom = false
    this.isVolumeFull = false
    this.isShortOfPages = false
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
    if (this.mayReap) this.reapStep()
    this.tellIfChanged()
    this.lock.drop()
    if (this.isTold) this.spread()
    this.reap()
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
    this.isForRoom = false
    this.isTold = false
    this.fresh()
    this.lock.drop()
    return errno
  }

  // ---- Telling those who watch files ----

  /** Whether anybody wants to hear of one of these changes. With nobody watching, this is all that it costs. */
  protected hears(changes: number): boolean {
    return (this.w[Head.WATCHED]! & changes) !== 0
  }
  private spread(): void {
    this.isTold = false
    this.witness!.spread()
  }
  /** `entry`: the name that `ino` was reached by, or 0. */
  private tell(change: Change, ino: number, entry: number, pair = 0): void {
    if (!this.hears(change)) return
    this.isTold = true
    this.witness!.tell(change, ino, entry, pair)
  }
  protected tellOpen(change: Change, ino: number, handle: number): void {
    if (!this.hears(change)) return
    this.isTold = true
    this.witness!.tellOpen(change, ino, handle)
  }
  /** The same for a file that a path has just led to. */
  private tellAt(change: Change, ino: number, dir: number, path: string): void {
    if (this.hears(change)) this.tell(change, ino, this.entryFor(ino, dir, path))
  }
  /** The name that `path` has just led to `ino` with, also through links, or 0 when it was no name. */
  private entryFor(ino: number, dir: number, path: string, links = 0): number {
    const parent = this.parentOf(dir, path)
    if (parent < 0 || parent >= COMPUTED || this.leafIsDots(path)) return 0
    this.pack(path, this.leafFrom, this.leafTo)
    const d = this.find(parent)
    const child = d > 0 ? this.w[this.at.dentry + d * D.WORDS + D.CHILD]! : 0
    if (child === ino) return d
    const isLink = child !== 0 && links < LOOP_MAX && this.w[this.inode(child) + I.MODE]! >>> 16 === FileType.LINK
    return isLink ? this.entryFor(ino, parent, this.linkText(child), links + 1) : 0
  }
  /** `handle` is new and comes from `path`. */
  protected tellOpened(handle: number, dir: number, path: string): void {
    if (!this.hears(OF_OPEN_FILES)) return
    const h = this.at.handle + handle * H.WORDS
    const ino = this.w[h + H.INODE]!
    if (ino >= COMPUTED) return
    // Until it is closed, this finds the name again. Without it, as for a file that was open before, all names are searched.
    if (this.w[this.inode(ino) + I.MODE]! >>> 16 !== FileType.DIR) this.set(h + H.DIR_AT, this.entryFor(ino, dir, path))
    const flags = this.w[h + H.FLAGS]!
    if (isNoted(flags)) this.tellOpen(Change.OPENED, ino, handle)
    if ((flags & OpenFlag.TRUNC) !== 0 && !this.created) this.tellOpen(Change.WRITTEN, ino, handle)
  }
  private tellClosing(handle: number, ino: number): void {
    const flags = this.w[this.at.handle + handle * H.WORDS + H.FLAGS]!
    if (isNoted(flags)) this.tellOpen((flags & OpenFlag.WRITE) !== 0 ? Change.CLOSED_WRITER : Change.CLOSED_READER, ino, handle)
  }
  /** A read changes nothing, so this is a change of its own. */
  protected tellRead(handle: number, ino: number): void {
    this.begin()
    this.tellOpen(Change.READ, ino, handle)
    this.end()
  }

  private tellIfChanged(): void {
    if (this.isForDisk) this.tellDisk()
    if (this.isForRoom) this.wakeFor(load(this.w, Head.DISK_IDLE))
    this.isForDisk = false
    this.isForRoom = false
  }
  private tellDisk(): void {
    const w = this.w
    const disk = load(w, Head.DISK_IDLE)
    const full = w[Head.DIRTY_PAGE_COUNT]! > this.at.pages >> 2
    if (disk === DiskState.IDLE || (disk === DiskState.GATHERING && full)) this.wakeFor(disk)
  }
  /** Wake the disk Worker, if it is still in this state, a sleeping one. */
  private wakeFor(disk: DiskState): void {
    const w = this.w
    if (disk === DiskState.AWAKE || Atomics.compareExchange(w, Head.DISK_IDLE, disk, DiskState.AWAKE) !== disk) return
    Atomics.add(w, Head.DISK_WAKE, 1)
    Atomics.notify(w, Head.DISK_WAKE)
  }

  /** Protected, as `mark` is, so that a test can stop a Worker between any two steps. */
  protected set(address: number, value: number): void {
    const w = this.w
    const n = w[Head.UNDO]!
    // What follows the log is everybody's. A throw leaves a change that can still be undone.
    if (n >= UNDO_PAIRS) throw new RangeError("store update too large")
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
    return this.w[this.inode(ino) + I.VOLUME]!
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
    out.ino = fileAt(w, this.at, ino)
    out.row = ino
    out.type = mode >>> 16
    out.mode = mode & PERMISSIONS
    out.uid = w[r + I.UID]!
    out.gid = w[r + I.GID]!
    out.aux = auxOf(out.type, w[r + I.AUX]!)
    if (out.type === FileType.FILE && out.aux !== 0) this.readSource(ino, out.source)
    out.nlink = w[r + I.NLINK]!
    out.volume = w[r + I.VOLUME]!
    out.size = this.readFloat(r + I.SIZE)
    const { times } = out
    for (let i = 0; i < Time.CONTENTS; i++) times[i] = w[r + I.ATIME + i]!
    const hasContents = out.type !== FileType.DIR
    times[Time.CONTENTS] = hasContents ? w[r + I.CONTENTS]! : 0
    times[Time.CONTENTS + 1] = hasContents ? w[r + I.CONTENTS + 1]! : 0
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

  /** The dentry of the packed name in directory `parent`, 0 when there is none, `NAMELESS` when only the disk knows, or `TORN`. */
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
    // Only now, so that a name that is there costs nothing more.
    return this.isNameless(parent) ? NAMELESS : 0
  }

  /** The directory whose names a path needs. */
  private absent = 0
  private isNameless(directory: number): boolean {
    this.absent = directory
    return this.w[this.inode(directory) + I.ABSENT] !== 0
  }

  /** Whether no other name may go where the packed name would. The names are open. */
  private isCrowded(parent: number): boolean {
    let count = 0
    for (let d = this.w[this.bucketOf(parent)]!; d > 0; d = this.w[this.at.dentry + d * D.WORDS + D.BUCKET_NEXT]!) {
      if (++count === BUCKET_NAMES) return true
    }
    return false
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
    // No C program could name it: for all of them the name ends there.
    const zero = this.nameBytes.indexOf(0)
    if (zero >= 0 && zero < this.nameLength) return -Errno.INVAL
    return this.mayChange(directory) ? 0 : -Errno.ACCES
  }

  /** Links on the way so far, in one call, and how much text they had. */
  private links = 0
  private linked = 0
  /** All links on the way count, not only nested ones: links that name each other branch without end. */
  private isLoop(target: string): boolean {
    this.linked += target.length
    return ++this.links > LOOP_MAX || this.linked > MOST_LINK_TEXT
  }
  private walk(dir: number, path: string, from: number, end: number, follow: boolean, depth: number): number {
    if (path.length === 0) return -Errno.NOENT
    if (path.length > LONGEST_PATH) return -Errno.NAMETOOLONG
    if (depth === 0) this.links = this.linked = 0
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
      if (dots === 2 && path.charCodeAt(at + 1) === 46) ino = this.above(ino)
      else if (dots !== 1) {
        if (next - at > LONGEST_NAME) return -Errno.NAMETOOLONG
        this.pack(path, at, next)
        const d = this.find(ino)
        if (d < 0) return d
        if (d === 0) return this.isComputed(ino) ? this.walkComputed(ino, path, at, end, follow, depth) : this.missing(ino)
        const child = w[this.at.dentry + d * D.WORDS + D.CHILD]!
        if (w[this.inode(child) + I.MODE]! >>> 16 === FileType.LINK && (follow || next < end)) {
          const target = this.linkText(child)
          if (this.isLoop(target)) return -Errno.LOOP
          ino = this.walk(ino, target, 0, target.length, true, depth + 1)
          if (ino < 0) return ino
          if (ino >= COMPUTED) return this.walkComputed(ino, path, next, end, follow, depth)
        } else ino = child
      }
      at = next
    }
    return ino
  }

  /** What `..` means in a directory. The one above a removed directory may be gone too, or in another row by now. */
  above(directory: number): number {
    const r = this.inode(directory)
    const parent = this.w[r + I.PARENT]!
    if (this.w[r + I.NLINK] !== 0) return parent
    const p = this.inode(parent)
    const isStillThere = this.w[p + I.MODE]! >>> 16 === FileType.DIR && this.w[p + I.NLINK] !== 0 && fileAt(this.w, this.at, parent) === this.w[r + I.ABOVE] && this.volumeOf(parent) === this.volumeOf(directory)
    return isStillThere ? parent : directory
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
    if (name === "..") return directory >= COMPUTED ? computed.parentOf(directory) : this.above(directory)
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
    const size = Math.min(this.readFloat(r + I.SIZE), PAGE)
    let slot = this.w[r + I.DIRECT]!
    let text = ""
    // A chain that ends early is one that changes while we read it. Whoever asked finds that out.
    while (text.length < size && slot > 0 && slot < this.at.dentries) {
      const from = (this.at.dentry + slot * D.WORDS + O.NAME) * 4
      text += String.fromCharCode(...this.bytes.subarray(from, from + Math.min(OVERFLOW_WORDS * 4, size - text.length)))
      slot = this.w[this.at.dentry + slot * D.WORDS + O.NEXT]!
    }
    return text
  }

  /** The directory of the last component, whose bounds go to `leafFrom` and `leafTo`. */
  private parentOf(dir: number, path: string, depth = 0): number {
    let end = path.length
    if (end > LONGEST_PATH) return -Errno.NAMETOOLONG
    while (end > 1 && path.charCodeAt(end - 1) === 47) end--
    const slash = path.lastIndexOf("/", end - 1)
    this.leafFrom = slash + 1
    this.leafTo = end
    const parent = slash < 0 ? (path.length === 0 ? -Errno.NOENT : dir) : this.walk(dir, path, 0, slash + 1, true, depth)
    if (parent < 0) return parent
    if (!this.isDirectory(parent)) return -Errno.NOTDIR
    if (!this.maySearch(parent)) return -Errno.ACCES
    return this.leafTo - this.leafFrom > LONGEST_NAME ? -Errno.NAMETOOLONG : parent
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

  /** The time must have been taken. Protected, for whoever mounts volumes. */
  protected newInode(type: number, mode: number, volume: number): number {
    const file = this.nextFile(volume)
    if (file === 0) return 0
    const ino = this.take(Head.INODE_FREE, Head.INODE_HIGH, this.at.inode, I.WORDS, this.at.inodes, I.DIRTY)
    if (ino === 0) return 0
    const r = this.inode(ino)
    this.openInode(r)
    this.set(r + I.MODE, (type << 16) | mode)
    this.set(r + I.UID, this.uid)
    this.set(r + I.GID, this.gid)
    this.set(r + I.NLINK, type === FileType.DIR ? 2 : 1)
    this.setFloat(r + I.SIZE, 0)
    this.setTime(r + I.ATIME, this.now)
    this.setTime(r + I.MTIME, this.now)
    this.setTime(r + I.CTIME, this.latest)
    this.setTime(r + I.CONTENTS, type === FileType.DIR ? NO_NAMES : this.latest)
    this.set(r + I.DIRTY, 0)
    this.set(r + I.AUX, 0)
    if (this.w[r + I.VOLUME] !== volume) this.set(r + I.VOLUME, volume)
    this.set(r + I.FILE, file)
    // A directory that had this row left these two there, where a file has pages.
    if (this.w[r + I.ABOVE] !== 0) this.set(r + I.ABOVE, 0)
    const cookie = type === FileType.DIR ? FIRST_COOKIE : 0
    if (this.w[r + I.COOKIE] !== cookie) this.set(r + I.COOKIE, cookie)
    this.dirtyInode(ino)
    return ino
  }

  /** A number that no file of this volume ever had, or 0 when all have been used up. All volumes in memory count together, and begin anew. */
  private nextFile(volume: number): number {
    if (volume !== FIRST_VOLUME) return this.nextMemoryFile()
    const file = this.w[Head.NEXT_FILE]!
    if (file > LAST_FILE) return 0
    this.set(Head.NEXT_FILE, file + 1)
    return file
  }

  private nextMemoryFile(): number {
    const file = this.w[Head.NEXT_MEMORY_FILE]! % LAST_FILE
    this.set(Head.NEXT_MEMORY_FILE, file + 1)
    return file + 1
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
  /** A page for contents, or for a map when `index` is one of `MapPage`. `replaced` is what stood in its place in the file's map. */
  private newPage(ino: number, index: number, replaced = 0): number {
    const volume = this.volumeOf(ino)
    if (volume !== FIRST_VOLUME && replaced === 0 && this.isFull(volume, index < 0)) return 0
    // One to take again is on the list for the disk.
    const page = (index < 0 || volume !== FIRST_VOLUME ? 0 : this.pageAgain()) || this.freshPage(volume)
    if (page === 0) return 0
    if (volume !== FIRST_VOLUME) this.countNew(volume, index < 0)
    const r = this.at.pageTable + page * P.WORDS
    this.set(r + P.INODE, ino)
    this.set(r + P.INDEX, index)
    this.set(r + P.PLACE, 0)
    this.w[r + P.USED] = 0
    return page
  }
  /** What a change needed, a volume in memory did not have. No disk can help. */
  private isVolumeFull = false
  private isFull(volume: number, isMap: boolean): boolean {
    const { w, at } = this
    this.isVolumeFull =
      [volume, FIRST_VOLUME].some((each) => w[mountRow(each) + MountField.PAGES]! >= w[mountRow(each) + MountField.LIMIT]!) ||
      (isMap && w[ALL_MAPS]! >= Math.floor(at.pages * MEMORY_SHARE))
    return this.isVolumeFull
  }
  private countNew(volume: number, isMap: boolean): void {
    this.countPages(volume, 1)
    if (isMap) this.set(ALL_MAPS, this.w[ALL_MAPS]! + 1)
    // Before the cache is full, so that whoever writes need not wait.
    if (this.w[Head.PAGES_LEFT]! < this.at.pages >> 2) this.isForRoom = true
  }
  /** No map names this page any more, and it is not in the cache. Of a volume in memory the disk Worker has it. */
  private losePlace(ino: number): void {
    const volume = this.volumeOf(ino)
    if (volume === FIRST_VOLUME) return
    this.countPages(volume, -1)
    const lost = this.w[Head.PLACES_LOST]! + 1
    this.set(Head.PLACES_LOST, lost)
    if (lost >= PLACES_LOST_LEAST) this.isForRoom = true
  }
  private countPages(volume: number, change: number): void {
    for (const each of [volume, FIRST_VOLUME]) {
      const at = mountRow(each) + MountField.PAGES
      this.set(at, this.w[at]! + change)
    }
  }
  /** What a change needed were pages of the cache. */
  private isShortOfPages = false
  private freshPage(volume: number): number {
    this.isShortOfPages = this.durable && this.w[Head.PAGES_LEFT]! <= keptForLoads(this.at) + this.spared + keptForMemory(this.at, volume)
    if (this.isShortOfPages) return 0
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
    if (volume !== FIRST_VOLUME && w[r + P.INDEX]! < 0) this.set(ALL_MAPS, w[ALL_MAPS]! - 1)
    this.set(r + P.PLACE, 0)
    this.set(r + P.NEXT, w[Head.PAGE_FREE]!)
    this.set(Head.PAGE_FREE, page)
    this.set(Head.PAGES_LEFT, w[Head.PAGES_LEFT]! + 1)
  }

  // ---- A file's page map ----

  /** Word that holds the page number of page `index`, 0 when its map page is missing, or `COLD_MAP`. `make` adds missing ones. */
  private slotOf(ino: number, index: number, make: boolean): number {
    const r = this.inode(ino)
    if (index < DIRECT_PAGES) return r + I.DIRECT + index
    let rest = index - DIRECT_PAGES
    if (rest < PAGE_WORDS) return this.within(ino, r + I.INDIRECT, MapPage.FIRST, rest, make)
    rest -= PAGE_WORDS
    const which = Math.floor(rest / PAGE_WORDS)
    const middle = this.within(ino, r + I.DOUBLE, MapPage.MAPS, which, make)
    return middle <= 0 ? middle : this.within(ino, middle, MapPage.OTHERS - which, rest % PAGE_WORDS, make)
  }
  /** What a word found by `slotOf` says: a page, 0 for none, or less for one that is only on disk. */
  private pageAt(slot: number): number {
    return slot > 0 ? this.w[slot]! : slot
  }

  private within(ino: number, pointer: number, map: number, index: number, make: boolean): number {
    let page = this.w[pointer]!
    if (page < 0) return COLD_MAP
    if (page === 0) {
      if (!make) return 0
      page = this.newPage(ino, map)
      if (page === 0) return 0
      this.w.fill(0, this.at.page + page * PAGE_WORDS, this.at.page + (page + 1) * PAGE_WORDS)
      this.set(pointer, page)
    }
    return this.at.page + page * PAGE_WORDS + index
  }

  // ---- Files ----

  open(dir: number, path: string, flags: number, mode: number): number {
    const result = this.openStep(dir, path, flags, mode)
    return this.lacks(result) ? this.withRoom(0, () => this.openStep(dir, path, flags, mode)) : result
  }
  private openStep(dir: number, path: string, flags: number, mode: number): number {
    this.begin()
    const ino = this.opened(dir, path, flags, mode)
    if (ino === MORE) return this.pauseStep()
    if (ino < 0) return this.abort(ino)
    const handle = this.newHandle(ino, flags, this.owner)
    if (handle === 0) return this.abort(-Errno.NFILE)
    this.tellOpened(handle, dir, path)
    this.end()
    return handle
  }
  /** The inode that a path opens, made or emptied as asked, or -errno. Inside a change. `MORE` has made the file shorter, which stays. */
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
    // One without a byte can still say that its contents are somewhere else.
    if ((flags & OpenFlag.TRUNC) !== 0 && (this.f[(r + I.SIZE) >> 1]! > 0 || (type === FileType.FILE && this.w[r + I.AUX] !== 0))) {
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
    if (depth === 0) this.links = this.linked = 0
    const parent = this.parentOf(dir, path, depth)
    if (parent < 0) return parent
    // A slash at the end asks for a directory, and this makes files.
    if (this.leafIsDots(path) || this.leafTo < path.length) return -Errno.ISDIR
    if (this.isComputed(parent)) return this.openThere(parent, path, flags)
    this.pack(path, this.leafFrom, this.leafTo)
    const d = this.find(parent)
    if (d < 0) return d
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
    const target = this.linkText(ino)
    return this.isLoop(target) ? -Errno.LOOP : this.openCreating(parent, target, flags, mode, depth + 1)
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
    this.takeTime()
    this.openNames()
    const ino = this.newInode(type, mode, this.volumeOf(parent))
    const d = ino === 0 ? 0 : this.attach(parent, ino)
    if (d === 0) return -Errno.NOSPC
    const p = this.inode(parent)
    if (type === FileType.DIR) {
      this.set(this.inode(ino) + I.PARENT, parent)
      this.set(p + I.NLINK, this.w[p + I.NLINK]! + 1)
    }
    this.touch(parent)
    this.tell(Change.CREATED, ino, d)
    return ino
  }

  // ---- Times ----

  /** The time that programs are told, and the one that no other change has. The same, unless the clock was put back. */
  private readonly now = new Int32Array(2)
  private readonly latest = new Int32Array(2)

  /**
   * Take the time for a change, with the lock held. Each one is later than all before it in this volume, if only by a
   * nanosecond. So "status changed" and `CONTENTS` say which version of a file somebody has seen. It is not undone:
   * nobody minds a time that was not used.
   */
  private takeTime(): void {
    const { w, now, latest } = this
    const ms = Date.now()
    const low = lowOf(ms)
    const high = highOf(ms)
    const [lastLow, lastHigh] = [w[Head.LATEST]!, w[Head.LATEST + 1]!]
    const isLater = high > lastHigh || (high === lastHigh && low >>> 0 > lastLow >>> 0)
    latest[0] = isLater ? low : lastLow + 1
    latest[1] = isLater ? high : lastHigh + (lastLow === -1 ? 1 : 0)
    // Many changes in one millisecond keep their order in what programs see. A clock that was put back shows.
    const isPutBack = lastHigh - high > 1
    now[0] = isPutBack ? low : latest[0]!
    now[1] = isPutBack ? high : latest[1]!
    w[Head.LATEST] = latest[0]!
    w[Head.LATEST + 1] = latest[1]!
  }
  /** The high half is nearly always what it was. */
  private setTime(address: number, time: Int32Array): void {
    this.set(address, time[0]!)
    if (this.w[address + 1] !== time[1]) this.set(address + 1, time[1]!)
  }

  /** A directory's or file's contents changed at the time that was taken. */
  private touch(ino: number): void {
    const r = this.inode(ino)
    this.openInode(r)
    this.setTime(r + I.MTIME, this.now)
    this.setTime(r + I.CTIME, this.latest)
    if (this.w[r + I.MODE]! >>> 16 !== FileType.DIR) this.setTime(r + I.CONTENTS, this.latest)
    this.dirtyInode(ino)
  }

  /** Give the packed name in `parent` to `ino`. The names are open. 0 when there is no room. */
  private attach(parent: number, ino: number): number {
    if (this.isCrowded(parent)) return 0
    const w = this.w
    const p = this.inode(parent)
    if (w[p + I.COOKIE]! > LAST_COOKIE) return 0
    const d = this.take(Head.DENTRY_FREE, Head.DENTRY_HIGH, this.at.dentry, D.WORDS, this.at.dentries, D.NEXT)
    if (d === 0) return 0
    const r = this.at.dentry + d * D.WORDS
    if (!this.putName(r)) return 0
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
    this.countName(ino, 1)
    this.dirtyDentry(d)
    return d
  }

  /** Anything but a directory got a name in memory, or lost one. */
  private countName(ino: number, change: number): void {
    const r = this.inode(ino)
    if (this.w[r + I.MODE]! >>> 16 !== FileType.DIR) this.set(r + I.NAMED, this.w[r + I.NAMED]! + change)
  }

  private putName(r: number): boolean {
    const count = (this.nameLength + 3) >> 2
    if (count <= INLINE_NAME_WORDS) {
      for (let i = 0; i < count; i++) this.set(r + D.NAME + i, this.name[i]!)
      return true
    }
    return this.putSlots(r + D.NAME, this.name, count)
  }
  /** Put words into slots of their own, one after another, and the number of the first one at `link`. */
  private putSlots(link: number, words: Int32Array, count: number): boolean {
    for (let i = 0; i < count; i += OVERFLOW_WORDS) {
      const slot = this.take(Head.DENTRY_FREE, Head.DENTRY_HIGH, this.at.dentry, D.WORDS, this.at.dentries, D.NEXT)
      if (slot === 0) return false
      this.set(link, slot)
      const at = this.at.dentry + slot * D.WORDS
      link = at + O.NEXT
      this.set(link, 0)
      for (let j = 0; j < OVERFLOW_WORDS && i + j < count; j++) this.set(at + O.NAME + j, words[i + j]!)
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
    this.countName(w[r + D.CHILD]!, -1)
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
    if (length > INLINE_NAME_WORDS * 4) this.releaseSlots(w[r + D.NAME]!)
    this.releaseSlot(d)
  }
  private releaseSlots(first: number): void {
    for (let slot = first; slot !== 0; ) {
      const next = this.w[this.at.dentry + slot * D.WORDS + O.NEXT]!
      this.releaseSlot(slot)
      slot = next
    }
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
    return this.end()
  }
  /** Nobody has this handle any more. Inside a change, after which `reap` may be due. */
  private releaseHandle(handle: number): void {
    const w = this.w
    const h = this.at.handle + handle * H.WORDS
    const ino = w[h + H.INODE]!
    if (w[h + H.FLOCK] !== 0) this.unlockFile(h, ino)
    if (this.hears(Change.CLOSED_WRITER | Change.CLOSED_READER)) this.tellClosing(handle, ino)
    this.set(h + H.INODE, 0)
    this.set(h + H.NEXT, w[Head.HANDLE_FREE]!)
    this.set(Head.HANDLE_FREE, handle)
    if (ino >= COMPUTED) return
    const r = this.inode(ino)
    this.set(r + I.OPENS, w[r + I.OPENS]! - 1)
    if (w[r + I.OPENS] !== 0) return
    if (w[r + I.NLINK] === 0) this.letDie(ino)
    // Its names are all on disk. The disk Worker may take the row back once it has seen it.
    else if (this.durable && w[r + I.NAMED] === 0 && w[r + I.MODE]! >>> 16 !== FileType.DIR) this.dirtyInode(ino)
  }

  /** End the operation, and free `ino` if nothing names or holds it any more. */
  private endAndDrop(ino: number): number {
    const r = this.inode(ino)
    if (this.w[r + I.NLINK] === 0 && this.w[r + I.OPENS] === 0) this.letDie(ino)
    return this.end()
  }

  /** Nothing names or holds `ino` any more. Its pages are freed after this change, by `reap`. */
  private letDie(ino: number): void {
    this.set(this.inode(ino) + I.NEXT_DYING, this.w[Head.DYING]!)
    this.set(Head.DYING, ino)
    this.mayReap = true
  }

  /**
   * Free the files that nothing names or holds. Of a large one, each step takes the lock for itself, so that nobody
   * waits for the size of somebody else's file. Who is ended here leaves the rest to the next one that lets a file go.
   * A page may not wait for the lock, and the change before this is over. So it does this later, in `reapLater`.
   */
  reap(): void {
    while (this.mayReap && this.lock.mayPark) {
      this.lock.stepAside()
      this.enter()
      this.reapLocked()
    }
  }
  async reapLater(): Promise<void> {
    while (this.mayReap) {
      await this.lock.takeAsync()
      this.reapLocked()
    }
  }
  /** One step of it by a caller that has the lock already, and gives it back. */
  reapLocked(): void {
    this.reapStep()
    this.tellIfChanged()
    this.lock.drop()
    if (this.isTold) this.spread()
  }
  /** Between changes. The lock stays. */
  private reapStep(): void {
    this.fresh()
    const ino = this.w[Head.DYING]!
    if (ino !== 0) this.dropFirst(ino)
    this.finish()
    this.mayReap = this.w[Head.DYING] !== 0
  }
  /** End one of several steps, and let those who wait for the lock have it first. */
  private pauseStep(): number {
    this.end()
    this.lock.stepAside()
    return MORE
  }

  /** Take what the first dying file has, or as much of it as one step may, and then the file. */
  private dropFirst(ino: number): void {
    const r = this.inode(ino)
    if (this.w[r + I.MODE]! >>> 16 === FileType.LINK) {
      this.releaseSlots(this.w[r + I.DIRECT]!)
      this.set(r + I.DIRECT, 0)
      return this.forget(ino)
    }
    if (this.cut(ino, 0) !== MORE) this.forget(ino)
  }

  /** The first dying file has no pages any more. */
  private forget(ino: number): void {
    const r = this.inode(ino)
    this.openInode(r)
    if (this.hears(Change.GONE)) this.witness!.tellGone(ino)
    this.set(r + I.MODE, 0)
    this.set(Head.DYING, this.w[r + I.NEXT_DYING]!)
    this.set(r + I.NEXT_DYING, 0)
    if (this.isKept(ino)) return this.dirtyInode(ino)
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
    const type = this.w[r + I.MODE]! >>> 16
    if (type !== FileType.FILE) return type === FileType.DIR ? -Errno.ISDIR : -Errno.BADF
    if (position < 0) return -Errno.INVAL
    // The whole range is read again after each fetch, so that it shows one state of the file. That needs all its pages
    // in memory at once. When they push each other out, the read goes on from where it was, page by page.
    let kept = 0
    let furthest = -1
    for (;;) {
      const n = this.consistent(r + I.SEQ, () => this.copyOut(ino, kept === 0 ? into : into.subarray(kept), position + kept))
      const all = kept + n
      if (this.cold < 0) {
        if (this.hears(Change.READ) && all > 0) this.tellRead(handle, ino)
        return all
      }
      if (this.cold <= furthest) kept = all
      furthest = Math.max(furthest, this.cold)
      const errno = this.fetch(ino, Math.ceil((position + into.length) / PAGE) - this.cold)
      if (errno < 0) return this.cutShort(all, errno)
    }
  }
  /** What comes before the page that cannot be read is right. The next read gets the error. */
  protected cutShort(done: number, errno: number): number {
    return done > 0 ? done : errno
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
      const page = this.pageAt(this.slotOf(ino, index, false))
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
    return this.pageAt(this.slotOf(ino, index + step, false)) === page + step
  }

  write(handle: number, from: Uint8Array, position: number): number {
    const most = stepPages(this.at) * PAGE
    if (from.length <= most) return this.writeWithRoom(handle, () => this.writeStep(handle, from, position))
    // As today, a very long write is several changes. A kill can leave a prefix of it.
    let done = 0
    while (done < from.length) {
      const part = from.subarray(done, done + most)
      const n = this.writeWithRoom(handle, () => this.writeStep(handle, part, position < 0 ? -1 : position + done))
      if (n < 0) return done > 0 ? done : n
      done += n
    }
    return done
  }

  /** `change` is one step of a write, and answers how many bytes it wrote. */
  writeWithRoom(handle: number, change: () => number): number {
    return this.stepAsideAfter(this.withRoom(this.handleInode(handle), change))
  }
  /**
   * After `bytes` were copied under the lock, which is free now. Several who do that all the time would take the lock
   * from each other, and from somebody who only wants to read a key. Answers `bytes`.
   */
  stepAsideAfter(bytes: number): number {
    if (bytes >= LONG_COPY) this.lock.stepAside()
    return bytes
  }

  /** The call can go on once the disk Worker has done something for it. */
  private lacks(result: number): boolean {
    return result === NAMELESS || result === MORE || (result === -Errno.NOSPC && this.durable)
  }

  /**
   * Try a change again once what it needs is there. A page, inode or name that waits for the disk is not free yet,
   * and a page that was saved can leave memory: with none left, ask the disk Worker, which does both. A page that is
   * only on disk is brought in first. Every try starts from the beginning, since the file may have changed.
   */
  private withRoom(ino: number, change: () => number): number {
    let tries = 0
    let fetched = 0
    let named = 0
    for (;;) {
      const result = change()
      if (result === MORE) continue
      if (result === NAMELESS) {
        const errno = ++named > NAME_TRIES ? -Errno.NOMEM : this.bringNames()
        if (errno < 0) return errno
        continue
      }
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
      const errno = this.askForRoom(ino)
      if (errno < 0) return errno
    }
  }
  /** What is missing in memory comes free without a commit. Only a full disk has to be asked with one. */
  private askForRoom(ino: number): number {
    const volume = this.volumeOf(ino)
    const needsDisk = this.isDiskFull() && volume === FIRST_VOLUME
    if (this.loader?.room && !needsDisk) return this.loader.room(this.isShortOfPages ? roomForStep(this.at, volume) : 0)
    return this.isStillFull() ? 0 - load(this.w, Head.FULL) : this.onSync()
  }

  /**
   * There is no room for more than what is unsaved now, so nothing may be added. The call then asks the disk Worker to
   * look again, like one that finds no free page, and gets its answer. Calls that take something away just go on.
   */
  private isDiskFull(): boolean {
    return load(this.w, Head.FULL) !== 0
  }
  /** What is done now needs no pages, and has to be possible on a full disk. */
  protected needsNoRoom = false
  /** The disk has no room, and that is where this inode is. */
  private lacksRoom(ino: number): boolean {
    return !this.needsNoRoom && this.isDiskFull() && this.volumeOf(ino) === FIRST_VOLUME
  }
  /** Nothing has changed since the disk Worker found it full, so it need not look again. It does so by itself now and then. */
  private isStillFull(): boolean {
    return this.isDiskFull() && load(this.w, Head.COMMITTING) === 0 && this.w[Head.FULL_AT] === this.w[Head.CHANGES]
  }

  /** Bring `count` pages from `cold` on into memory. */
  private fetch(ino: number, count: number): number {
    return this.loader ? this.loader.load(ino, this.cold, count) : -Errno.IO
  }

  private bringNames(): number {
    return this.loader ? this.loader.names(this.absent) : -Errno.IO
  }

  private writeStep(handle: number, all: Uint8Array, position: number): number {
    const ino = this.handleInode(handle)
    if (ino === 0) return -Errno.BADF
    if (all.length === 0) return 0
    this.begin()
    if (this.lacksRoom(ino)) return this.abort(-Errno.NOSPC)
    this.plan(Math.ceil(all.length / PAGE))
    const r = this.inode(ino)
    if (this.w[r + I.MODE]! >>> 16 !== FileType.FILE) return this.abort(-Errno.BADF)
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
    this.takeTime()
    this.touch(ino)
    this.tellOpen(Change.WRITTEN, ino, handle)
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
      const old = this.pageAt(slot)
      const offset = index === first ? start % PAGE : 0
      const at = index * PAGE + offset - start
      const n = Math.min(PAGE - offset, from.length - at)
      const whole = offset === 0 && (n === PAGE || index * PAGE + n >= size)
      // What is replaced entirely need not be fetched first, but its place in the map must be there.
      if (slot < 0 || (old < 0 && !whole)) {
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
    const old = this.pageAt(slot)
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
    const page = this.newPage(ino, index, old)
    if (page === 0) return 0
    if (old < 0) this.losePlace(ino)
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
    if (ino === 0 || this.w[this.inode(ino) + I.MODE]! >>> 16 !== FileType.FILE) return -Errno.BADF
    if (!(size >= 0)) return -Errno.INVAL
    if (size > SIZE_MOST) return -Errno.FBIG
    // As on Linux, where it is allowed and changes nothing.
    if (ino >= COMPUTED) return 0
    return this.withRoom(ino, () => this.truncateStep(handle, ino, size))
  }

  private truncateStep(handle: number, ino: number, size: number): number {
    const r = this.inode(ino)
    this.begin()
    if (size > this.f[(r + I.SIZE) >> 1]! && this.lacksRoom(ino)) return this.abort(-Errno.NOSPC)
    const errno = this.cut(ino, size)
    if (errno === MORE) return this.pauseStep()
    if (errno !== 0) return this.abort(errno)
    this.tellOpen(Change.WRITTEN, ino, handle)
    return this.end()
  }

  /**
   * Set the size of a file. One with many pages past it only gets shorter by a step, which leaves it whole, and the result
   * is `MORE`. When its contents are not here, they still are not until the last step.
   */
  private cut(ino: number, size: number): number {
    const r = this.inode(ino)
    const old = this.f[(r + I.SIZE) >> 1]!
    this.openInode(r)
    const wanted = Math.ceil(size / PAGE)
    const keep = this.freeDown(ino, Math.ceil(old / PAGE), wanted)
    if (keep < this.w[r + I.CUT]! && this.isKept(ino)) this.set(r + I.CUT, keep)
    this.dropMaps(r, keep)
    const errno = size > old ? this.clearPastEnd(ino, old, size) : 0
    if (errno !== 0) return errno
    this.freeReplaced()
    this.setFloat(r + I.SIZE, keep > wanted ? keep * PAGE : size)
    // Nobody needs contents any more that are still to come, or that are somewhere else.
    if (keep === 0 && this.w[r + I.MODE]! >>> 16 === FileType.FILE) this.dropSource(ino)
    this.takeTime()
    this.touch(ino)
    return keep > wanted ? MORE : 0
  }

  /**
   * Free pages from `end` down to `keep`, at most `STEP_PAGES` of them, and answer where that stopped. The holes of a
   * file cost next to nothing: a program can make one of 4 GiB with one call.
   */
  private freeDown(ino: number, end: number, keep: number): number {
    let freed = 0
    let looked = 0
    let index = end
    while (index > keep && freed < STEP_PAGES && looked++ < STEP_LOOKS) {
      const slot = this.slotOf(ino, index - 1, false)
      // The whole map page is missing. One on disk is made later without the pages past `CUT`.
      if (slot <= 0) {
        index = Math.max(keep, firstOfMap(index - 1))
        continue
      }
      index--
      const page = this.w[slot]!
      if (page === 0) continue
      this.set(slot, 0)
      if (page > 0) this.freePage(page)
      else this.losePlace(ino)
      freed++
    }
    // A file that grows has nothing past its end.
    return Math.max(index, keep)
  }

  /** Free map pages once no page they could name is left. */
  private dropMaps(r: number, keep: number): void {
    const w = this.w
    const double = w[r + I.DOUBLE]!
    if (double > 0) {
      const from = Math.max(0, Math.ceil((keep - DIRECT_PAGES - PAGE_WORDS) / PAGE_WORDS))
      for (let i = from; i < PAGE_WORDS; i++) {
        const slot = this.at.page + double * PAGE_WORDS + i
        if (w[slot] !== 0) this.dropMap(slot)
      }
    }
    if (keep <= DIRECT_PAGES + PAGE_WORDS && double !== 0) this.dropMap(r + I.DOUBLE)
    if (keep <= DIRECT_PAGES && w[r + I.INDIRECT] !== 0) this.dropMap(r + I.INDIRECT)
  }
  private dropMap(pointer: number): void {
    const page = this.w[pointer]!
    this.set(pointer, 0)
    if (page > 0) this.freePage(page)
  }

  stat(dir: number, path: string, follow: boolean, out: Stat): number {
    const result = this.statStep(dir, path, follow, out)
    return this.lacks(result) ? this.withRoom(0, () => this.statStep(dir, path, follow, out)) : result
  }
  private statStep(dir: number, path: string, follow: boolean, out: Stat): number {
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
    if (cookie < 1 && !sink(".", fileAt(w, this.at, ino), FileType.DIR, 1)) return 0
    if (cookie < 2 && !sink("..", fileAt(w, this.at, this.above(ino)), FileType.DIR, 2)) return 0
    // Copy a batch in one consistent read, then hand it out: the sink may write guest memory.
    let after = Math.max(cookie, 2)
    const hint = this.at.handle + handle * H.WORDS + H.DIR_AT
    for (;;) {
      const batch: { name: string; ino: number; type: number; cookie: number; d: number }[] = []
      const found = this.consistent(r + I.SEQ, () => {
        batch.length = 0
        if (this.isNameless(ino)) return NAMELESS
        let d = this.entryAfter(r, ino, after, w[hint]!)
        while (d > 0 && batch.length < 64) {
          const e = this.at.dentry + d * D.WORDS
          const child = w[e + D.CHILD]!
          batch.push({ name: this.nameOf(d), ino: fileAt(w, this.at, child), type: w[this.inode(child) + I.MODE]! >>> 16, cookie: w[e + D.COOKIE]!, d })
          d = w[e + D.NEXT]!
        }
        return d === TORN ? TORN : 0
      })
      if (found === NAMELESS) {
        const errno = this.bringNames()
        if (errno < 0) return errno
        continue
      }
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
    return this.lacks(result) ? this.withRoom(0, () => this.mkdirStep(dir, path, mode)) : result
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
    const result = this.removeStep(dir, path, directory)
    return this.lacks(result) ? this.withRoom(0, () => this.removeStep(dir, path, directory)) : result
  }
  private removeStep(dir: number, path: string, directory: boolean): number {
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
    this.tell(Change.DELETED, ino, d)
    this.detach(d)
    this.takeTime()
    this.unlinked(parent, ino)
    this.touch(parent)
    return this.endAndDrop(ino)
  }

  /** A name leads into another volume only where that one is mounted. */
  private isMountPoint(parent: number, child: number): boolean {
    return this.volumeOf(parent) !== this.volumeOf(child)
  }

  /** `parent` lost a name of `ino`. */
  private unlinked(parent: number, ino: number): void {
    const w = this.w
    const r = this.inode(ino)
    this.openInode(r)
    if (w[r + I.MODE]! >>> 16 === FileType.DIR) {
      this.set(r + I.NLINK, 0)
      this.set(r + I.ABOVE, fileAt(w, this.at, parent))
      const p = this.inode(parent)
      this.set(p + I.NLINK, w[p + I.NLINK]! - 1)
    } else {
      this.set(r + I.NLINK, w[r + I.NLINK]! - 1)
      this.tell(Change.ATTRIBUTES, ino, ALONE)
    }
    this.setTime(r + I.CTIME, this.latest)
    this.dirtyInode(ino)
  }

  rename(fromDir: number, from: string, toDir: number, to: string): number {
    const result = this.renameStep(fromDir, from, toDir, to)
    return this.lacks(result) ? this.withRoom(0, () => this.renameStep(fromDir, from, toDir, to)) : result
  }
  private renameStep(fromDir: number, from: string, toDir: number, to: string): number {
    const w = this.w
    const at = this.at.dentry
    this.begin()
    const source = this.parentOf(fromDir, from)
    if (source < 0) return this.abort(source)
    const isDots = this.leafIsDots(from)
    const d = isDots ? 0 : this.leaf(source, from, Errno.PERM)
    if (d === NAMELESS) return this.abort(d)
    const target = this.parentOf(toDir, to)
    if (target < 0) return this.abort(target)
    if (this.isApart(source, target)) return this.abort(-Errno.XDEV)
    if (isDots || this.leafIsDots(to)) return this.abort(-Errno.BUSY)
    if (this.isComputed(source)) return this.abort(d === -Errno.PERM ? this.leaf(target, to, Errno.PERM) : d)
    if (d === 0) return this.abort(-Errno.NOENT)
    const ino = w[at + d * D.WORDS + D.CHILD]!
    if (this.isMountPoint(source, ino)) return this.abort(-Errno.BUSY)
    const isDirectory = w[this.inode(ino) + I.MODE]! >>> 16 === FileType.DIR
    if (w[this.inode(target) + I.NLINK] === 0) return this.abort(-Errno.NOENT)
    for (let up = target; isDirectory && up !== ROOT_INO; up = w[this.inode(up) + I.PARENT]!) if (up === ino) return this.abort(-Errno.INVAL)
    this.pack(to, this.leafFrom, this.leafTo)
    const over = this.find(target)
    if (over < 0) return this.abort(over)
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
    // No other move has this number before four thousand million others.
    const pair = this.w[Head.MOVED]!
    this.tell(Change.MOVED_FROM, ino, d, pair)
    this.detach(d)
    if (over !== 0) this.detach(over)
    this.pack(to, this.leafFrom, this.leafTo)
    const renamed = this.attach(target, ino)
    if (renamed === 0) return this.abort(-Errno.NOSPC)
    this.tell(Change.MOVED_TO, ino, renamed, pair)
    this.takeTime()
    const r = this.inode(ino)
    this.openInode(r)
    this.setTime(r + I.CTIME, this.latest)
    this.dirtyInode(ino)
    if (isDirectory && source !== target) {
      this.set(r + I.PARENT, target)
      this.set(this.inode(source) + I.NLINK, w[this.inode(source) + I.NLINK]! - 1)
      this.set(this.inode(target) + I.NLINK, w[this.inode(target) + I.NLINK]! + 1)
    }
    this.touch(source)
    if (target !== source) this.touch(target)
    if (old !== 0) this.unlinked(target, old)
    this.tell(Change.MOVED, ino, ALONE)
    return old === 0 ? this.end() : this.endAndDrop(old)
  }

  /** Two directories are in different volumes. All that is computed is in one. */
  private isApart(one: number, other: number): boolean {
    if (this.isComputed(one) || this.isComputed(other)) return this.isComputed(one) !== this.isComputed(other)
    return this.volumeOf(one) !== this.volumeOf(other)
  }

  link(fromDir: number, from: string, toDir: number, to: string): number {
    const result = this.linkStep(fromDir, from, toDir, to)
    return this.lacks(result) ? this.withRoom(0, () => this.linkStep(fromDir, from, toDir, to)) : result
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
    const d = this.attach(parent, ino)
    if (d === 0) return this.abort(-Errno.NOSPC)
    this.takeTime()
    this.openInode(r)
    this.set(r + I.NLINK, this.w[r + I.NLINK]! + 1)
    this.setTime(r + I.CTIME, this.latest)
    this.dirtyInode(ino)
    this.touch(parent)
    this.tell(Change.ATTRIBUTES, ino, ALONE)
    this.tell(Change.CREATED, ino, d)
    return this.end()
  }

  symlink(target: string, dir: number, path: string): number {
    if (target.length === 0) return -Errno.NOENT
    if (target.length > LONGEST_PATH) return -Errno.NAMETOOLONG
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
    const text = new Uint8Array(Math.ceil(target.length / 4) * 4)
    for (let i = 0; i < target.length; i++) text[i] = target.charCodeAt(i)
    const r = this.inode(ino)
    if (!this.putSlots(r + I.DIRECT, new Int32Array(text.buffer), text.length / 4)) return this.abort(-Errno.NOSPC)
    this.setFloat(r + I.SIZE, target.length)
    return this.end()
  }

  readlink(dir: number, path: string): string | number {
    let text = ""
    const step = (): number => this.consistent(Head.NAMES, () => {
      const ino = this.walk(dir, path, 0, path.length, false, 0)
      if (ino < 0) return ino
      if (ino >= COMPUTED) return this.computedText(ino, (computed) => void (text = computed))
      if (this.w[this.inode(ino) + I.MODE]! >>> 16 !== FileType.LINK) return -Errno.INVAL
      text = this.linkText(ino)
      return 0
    })
    const result = this.withRoom(0, step)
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

  /**
   * Say that the contents of a file are not in the store, what they are, and how long. Without a `hash`, that they are
   * now, and whatever pages the file has count again. An empty file, or one that had a hash before.
   */
  setSource(handle: number, hash: Int32Array | undefined, size: number): number {
    const ino = this.handleInode(handle)
    if (ino === 0 || this.w[this.inode(ino) + I.MODE]! >>> 16 !== FileType.FILE) return -Errno.BADF
    return this.withRoom(0, () => this.setSourceStep(ino, hash, size))
  }
  private setSourceStep(ino: number, hash: Int32Array | undefined, size: number): number {
    const r = this.inode(ino)
    this.begin()
    if (this.w[r + I.AUX] === 0 && this.f[(r + I.SIZE) >> 1] !== 0) return this.abort(-Errno.INVAL)
    this.openInode(r)
    if (hash === undefined) this.dropSource(ino)
    else if (!this.putSource(ino, hash)) return this.abort(-Errno.NOSPC)
    this.setFloat(r + I.SIZE, size)
    this.takeTime()
    this.touch(ino)
    return this.end()
  }
  /** Inside a change, with the inode open. False when there is no slot for it. */
  private putSource(ino: number, hash: Int32Array): boolean {
    const link = this.inode(ino) + I.AUX
    const slot = this.w[link]!
    if (slot === 0) return this.putSlots(link, hash, SOURCE_WORDS)
    const to = this.at.dentry + slot * D.WORDS + O.NAME
    for (let i = 0; i < SOURCE_WORDS; i++) this.set(to + i, hash[i]!)
    return true
  }
  /** The same. The file must be one, and need not have a source. */
  private dropSource(ino: number): void {
    const link = this.inode(ino) + I.AUX
    if (this.w[link] === 0) return
    this.releaseSlots(this.w[link]!)
    this.set(link, 0)
  }
  /** Inside a change: whether this is a file whose contents are not here, but are these. */
  private hasSource(ino: number, hash: Int32Array): boolean {
    const r = this.inode(ino)
    if (this.w[r + I.MODE]! >>> 16 !== FileType.FILE || this.w[r + I.AUX] === 0) return false
    const from = this.at.dentry + this.w[r + I.AUX]! * D.WORDS + O.NAME
    return hash.every((word, i) => word === this.w[from + i])
  }
  /** For a file that has one. Inside a change, or as part of `stat`. */
  private readSource(ino: number, into: Int32Array): void {
    const from = this.at.dentry + this.w[this.inode(ino) + I.AUX]! * D.WORDS + O.NAME
    for (let i = 0; i < SOURCE_WORDS; i++) into[i] = this.w[from + i]!
  }

  utimes(handle: number, atime: bigint | undefined, mtime: bigint | undefined): number {
    const ino = this.handleInode(handle)
    if (ino === 0) return -Errno.BADF
    if (ino >= COMPUTED) return -Errno.PERM
    this.begin()
    const refused = this.refuseTimes(ino, atime, mtime)
    if (refused !== 0) return this.abort(refused)
    const r = this.inode(ino)
    this.openInode(r)
    this.takeTime()
    this.setTime(r + I.CTIME, this.latest)
    this.giveTime(r + I.ATIME, atime)
    this.giveTime(r + I.MTIME, mtime)
    this.dirtyInode(ino)
    this.tellOpen(timesChange(atime, mtime), ino, handle)
    return this.end()
  }

  /** 0 when this user may give a file these times, or -errno. For the time that it is now, the right to write is enough. */
  private refuseTimes(ino: number, atime: bigint | undefined, mtime: bigint | undefined): number {
    if (this.uid === 0 || this.uid === this.w[this.inode(ino) + I.UID]) return 0
    if (atime !== TIME_NOW || mtime !== TIME_NOW) return -Errno.PERM
    return this.may(ino, May.WRITE) ? 0 : -Errno.ACCES
  }
  private giveTime(address: number, ns: bigint | undefined): void {
    if (ns === undefined) return
    if (ns !== TIME_NOW) putNs(this.pair, 0, ns)
    this.setTime(address, ns === TIME_NOW ? this.now : this.pair)
  }

  chmod(dir: number, path: string, mode: number): number {
    return this.withRoom(0, () => this.chmodStep(dir, path, mode))
  }
  private chmodStep(dir: number, path: string, mode: number): number {
    this.begin()
    const ino = this.walk(dir, path, 0, path.length, true, 0)
    if (ino < 0 || ino >= COMPUTED) return this.abort(ino < 0 ? ino : -Errno.PERM)
    if (!this.setMode(ino, mode)) return this.abort(-Errno.PERM)
    this.tellAt(Change.ATTRIBUTES, ino, dir, path)
    return this.end()
  }
  /** The same for an open file, which may have no name any more. */
  chmodOpen(handle: number, mode: number): number {
    const ino = this.handleInode(handle)
    if (ino === 0) return -Errno.BADF
    if (ino >= COMPUTED) return -Errno.PERM
    this.begin()
    if (!this.setMode(ino, mode)) return this.abort(-Errno.PERM)
    this.tellOpen(Change.ATTRIBUTES, ino, handle)
    return this.end()
  }
  /** Inside a change. */
  private setMode(ino: number, mode: number): boolean {
    const r = this.inode(ino)
    if (this.uid !== 0 && this.uid !== this.w[r + I.UID]) return false
    const old = this.w[r + I.MODE]!
    this.openInode(r)
    if (old >>> 16 === FileType.DIR && ((old ^ mode) & SEARCH_BITS) !== 0) this.openMoved()
    this.set(r + I.MODE, (old & ~PERMISSIONS) | (mode & PERMISSIONS))
    this.takeTime()
    this.setTime(r + I.CTIME, this.latest)
    this.dirtyInode(ino)
    return true
  }
  chown(dir: number, path: string, uid: number, gid: number): number {
    return this.withRoom(0, () => this.chownStep(dir, path, uid, gid))
  }
  private chownStep(dir: number, path: string, uid: number, gid: number): number {
    this.begin()
    const ino = this.walk(dir, path, 0, path.length, true, 0)
    if (ino < 0) return this.abort(ino)
    if (this.uid !== 0 || ino >= COMPUTED) return this.abort(-Errno.PERM)
    const r = this.inode(ino)
    this.openInode(r)
    if (this.w[r + I.MODE]! >>> 16 === FileType.DIR) this.openMoved()
    this.set(r + I.UID, uid)
    this.set(r + I.GID, gid)
    this.takeTime()
    this.setTime(r + I.CTIME, this.latest)
    this.dirtyInode(ino)
    this.tellAt(Change.ATTRIBUTES, ino, dir, path)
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
      sleep(w, Head.SYNC_DONE, done)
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
      this.lock.takeOver()
      Atomics.add(w, Head.RECOVERIES, 1)
    } else this.enter()
    // It may have been ended while it freed a file.
    this.mayReap = true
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
