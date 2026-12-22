import { NOW, setMs, newTime, type Time } from "../../../abi/time.ts"
import { DirSink, Errno, FileType, LockKind, OpenFlag, ROOT_INO, Stat, Store } from "../store.ts"
import {
  DentryField as D, DentryFlag, DIRECT_PAGES, DiskState, END, HandleField as H, Head, INLINE_NAME_WORDS, InodeField as I, Layout,
  OVERFLOW_WORDS, OverflowField as O, PAGE, PAGE_WORDS, PageField as P, PageState, PERMISSIONS, STEP_PAGES,
} from "./layout.ts"
import { SharedLock } from "./lock.ts"
import { Last, type Lookup, makeLookup, May, TEXT_LIMIT, Who } from "./lookup.ts"
import { EARLIEST, LATEST, nanosAt, secondsAt, upperWord } from "./times.ts"
import { settle, undoAll } from "./undo.ts"

/** A reader met a half-made change: read again. Never an errno. */
const TORN = -100_000
/** A change needs the page in `cold`, which is only on disk. Never an errno. */
const COLD = -100_001
/** How often a write that finds no free page asks the disk for some. */
const ROOM_TRIES = 6
/** A change needs at most three cold pages. When they do not come together, unsaved pages leave them no room. */
const COLD_TRIES = 8
/** Links that lead one to the next, on the way to a file that is made. */
const LOOP_MAX = 40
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
/** The first two places in a directory are `.` and `..`. */
const FIRST_COOKIE = 3
/** More version words than one change opens. */
const OPENED_MOST = 16

export const ReadMode = { SEQUENCE: "sequence", LOCK: "lock" } as const
export type ReadMode = (typeof ReadMode)[keyof typeof ReadMode]

/** Names of a directory that one look takes. */
const LISTED_AT_ONCE = 64
interface Listed { readonly name: string; readonly ino: number; readonly type: number; readonly cookie: number; readonly d: number }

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
  onSync: () => number = () => 0
  retries = 0
  protected readonly f: Float64Array
  readonly paths: Lookup
  /** The version words that this change made odd, and how many. */
  private readonly odd = new Int32Array(OPENED_MOST)
  private oddCount = 0
  /** The disk has to hear of what was changed since the lock was taken. */
  private isForDisk = false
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
    this.paths = makeLookup(this.all, at, () => this.enter(), () => this.lock.drop())
  }
  /** For whom paths are looked up and files made. Root by default. */
  actFor(uid: number, gid: number): void {
    this.paths.who[Who.UID] = uid
    this.paths.who[Who.GID] = gid
  }
  private get uid(): number {
    return this.paths.who[Who.UID]!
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
    w[Head.DISK_IDLE] = DiskState.AWAKE
    const root = at.inode + ROOT_INO * I.WORDS
    w[root + I.MODE] = (FileType.DIR << 16) | 0o755
    w[root + I.NLINK] = 2
    w[root + I.PARENT] = ROOT_INO
    w[root + I.COOKIE] = FIRST_COOKIE
    const now = newTime()
    setMs(now, Date.now())
    for (const field of [I.ATIME, I.MTIME, I.CTIME]) w.set([now.seconds, upperWord(now.seconds, now.nanos)], root + field)
    const f = new Float64Array(memory, at.base * 4)
    for (const word of [Head.NUMBER, root + I.BORN, root + I.VERSION]) f[word >> 1] = 1
  }

  // ---- The operation frame ----

  /** Take the lock. A change that a throw of this Worker left open is undone or finished first. */
  protected enter(): void {
    if (this.lock.take()) this.repair()
  }
  /** How often a call that threw left a change open. */
  repairs = 0
  protected repair(): number {
    this.repairs++
    const undone = settle(this.all, this.at)
    this.finishDying()
    // The change may have been over, and only the disk not told yet.
    if (this.durable) this.tellDisk()
    return undone
  }

  begin(): void {
    this.enter()
    this.isForDisk = false
    this.fresh()
  }
  private fresh(): void {
    this.oddCount = 0
    this.released = 0
    this.spared = 0
    // Left over when the last change was undone.
    this.replaced.length = 0
  }

  /** The change is done. From here on it cannot be undone, and readers see it. The lock stays. */
  protected finish(): void {
    const count = this.w[Head.UNDO]!
    // While it can still be undone: one change too many does no harm, and one that was not counted would.
    if (this.isForDisk) this.w[Head.CHANGES] = this.w[Head.CHANGES]! + 1
    // The mark comes before the first reader can see the change: a kill from here on finishes it.
    if (this.oddCount > 0) this.letReadersIn(count)
    this.mark(0)
    if (this.released !== 0) Atomics.notify(this.w, this.released)
    this.fresh()
  }

  private letReadersIn(count: number): void {
    const { odd, w } = this
    this.mark(-count)
    // Whoever sees an even version also sees all that was changed before it.
    load(w, Head.UNDO)
    for (let i = 0; i < this.oddCount; i++) this.letReadersInto(odd[i]!)
  }
  protected letReadersInto(version: number): void {
    this.w[version]! += 1
  }

  /** Wake the disk Worker if it must know, then let the next one in. In this order, or a kill between them would leave a change unsaved. */
  private leave(): number {
    this.tellIfChanged()
    this.lock.drop()
    return 0
  }

  end(): number {
    this.finish()
    return this.leave()
  }

  /** End an operation that changed nothing yet, or undo what it changed. */
  abort(errno: number): number {
    undoAll(this.all, this.at, this.w[Head.UNDO]!)
    store(this.w, Head.UNDO, 0)
    this.isForDisk = false
    this.fresh()
    this.lock.drop()
    return errno
  }

  protected tellIfChanged(): void {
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

  protected setFloat(address: number, value: number): void {
    this.pairFloat[0] = value
    this.set(address, this.pair[0]!)
    this.set(address + 1, this.pair[1]!)
  }

  /** A time in an inode. Beyond the first and the last one that fit, it is the nearest of them. */
  private setTime(address: number, seconds: number, nanos: number): void {
    const kept = Math.min(Math.max(seconds, EARLIEST), LATEST)
    this.set(address, kept | 0)
    this.set(address + 1, upperWord(kept, kept === seconds ? nanos : 0))
  }
  /** What the clock says at a change. */
  private readonly now = newTime()
  private look(): void {
    setMs(this.now, Date.now())
  }
  private setNow(address: number): void {
    this.setTime(address, this.now.seconds, this.now.nanos)
  }
  /** One number that no file and no version had before. Some are lost when a change is undone. */
  private nextNumber(): number {
    return (this.f[Head.NUMBER >> 1]! += 1)
  }

  /**
   * Make readers wait: of names, of names that go away or move, which can make an answer wrong that led somewhere, and of
   * an inode, whose first word is `record`.
   */
  private openNames(): void {
    this.openSequence(Head.NAMES)
  }
  private openMoved(): void {
    this.openSequence(Head.MOVED)
  }
  protected openInode(record: number): void {
    this.openSequence(record + I.SEQ)
  }

  /** On ARM a plain store may move above an atomic one, but not above the atomic load behind it. */
  private openSequence(address: number): void {
    const seq = this.w[address]!
    if ((seq & 1) !== 0) return
    this.odd[this.oddCount++] = address
    this.set(address, seq + 1)
    store(this.w, address, seq + 1)
    load(this.w, address)
  }

  // ---- Reading without the lock ----

  protected inode(ino: number): number {
    return this.at.inode + ino * I.WORDS
  }

  /**
   * Runs `attempt` until nothing changed under it. What it works on comes as `a`, `b` and `c`, because a function of its own
   * for each call would be garbage after it.
   */
  protected consistent<A, B, C>(sequence: number, attempt: (a: A, b: B, c: C) => number, a: A, b?: B, c?: C): number {
    const w = this.w
    if (this.readMode === ReadMode.LOCK) return this.locked(attempt, a, b as B, c as C)
    for (let i = 0; i < TRIES_BEFORE_LOCK; i++) {
      const before = load(w, sequence)
      if ((before & 1) === 0) {
        const result = this.attempt(sequence, before, attempt, a, b as B, c as C)
        store(this.fence, 0, 0)
        if (load(w, sequence) === before && result !== TORN) return result
      }
      this.retries++
    }
    return this.locked(attempt, a, b as B, c as C)
  }

  /** Links read during a change can lead outside the tables, which throws. Only then is that not an error. */
  private attempt<A, B, C>(sequence: number, before: number, attempt: (a: A, b: B, c: C) => number, a: A, b: B, c: C): number {
    try {
      return attempt.call(this, a, b, c)
    } catch (error) {
      if (load(this.w, sequence) === before) throw error
      return TORN
    }
  }

  private locked<A, B, C>(attempt: (a: A, b: B, c: C) => number, a: A, b: B, c: C): number {
    this.enter()
    const result = attempt.call(this, a, b, c)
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
    out.size = this.readFloat(r + I.SIZE)
    this.readTime(r + I.ATIME, out.atime)
    this.readTime(r + I.MTIME, out.mtime)
    this.readTime(r + I.CTIME, out.ctime)
    out.born = this.readFloat(r + I.BORN)
    out.version = this.readFloat(r + I.VERSION)
    return 0
  }
  private readTime(address: number, out: Time): void {
    out.seconds = secondsAt(this.w, address)
    out.nanos = nanosAt(this.w, address)
  }

  // ---- Names ----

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

  private may(ino: number, want: number): boolean {
    return this.paths.may(ino, this.w[this.inode(ino) + I.MODE]!, want)
  }
  maySearch(ino: number): boolean {
    return this.may(ino, May.SEARCH)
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

  // ---- Paths that are strings ----

  find(dir: number, path: string, follow: boolean): number {
    const { paths } = this
    const length = paths.put(path)
    return length < 0 ? length : paths.find(paths.text, TEXT_LIMIT, dir, 0, length, follow ? 1 : 0)
  }
  /** The directory of the last name, which is ready for `paths.entry` then, or -errno. */
  parentOf(dir: number, path: string): number {
    const { paths } = this
    const length = paths.put(path)
    return length < 0 ? length : paths.parent(paths.text, TEXT_LIMIT, dir, 0, length)
  }
  /** The same for a name that is about to be given. */
  placeFor(dir: number, path: string): number {
    const parent = this.parentOf(dir, path)
    if (parent < 0) return parent
    return this.last !== Last.NAME || this.paths.entry(parent) !== 0 ? -Errno.EXIST : parent
  }
  private get last(): Last {
    return this.paths.who[Who.LAST]!
  }
  /** Why `/`, `.` and `..` cannot be removed, as Linux has it. */
  private keepsDots(directory: boolean): number {
    if (!directory) return -Errno.ISDIR
    if (this.last === Last.NONE) return -Errno.BUSY
    return this.last === Last.DOT ? -Errno.INVAL : -Errno.NOTEMPTY
  }
  private childOf(d: number): number {
    return this.w[this.at.dentry + d * D.WORDS + D.CHILD]!
  }
  protected typeAt(ino: number): number {
    return this.w[this.inode(ino) + I.MODE]! >>> 16
  }

  // ---- Allocation, under the lock ----

  /**
   * Take a slot from a free list or from above the high mark. 0 when the table is full. Whoever fills it notes only what
   * means something in a free slot. So a change may not take one that it has freed itself: undoing it would not bring
   * back what was there.
   */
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

  /** The clock was looked at. */
  private newInode(type: number, mode: number): number {
    const ino = this.take(Head.INODE_FREE, Head.INODE_HIGH, this.at.inode, I.WORDS, this.at.inodes, I.DIRTY)
    if (ino === 0) return 0
    const { f, w, now: { seconds, nanos } } = this
    const r = this.inode(ino)
    this.openInode(r)
    this.set(r + I.MODE, (type << 16) | mode)
    this.set(r + I.DIRTY, 0)
    // The other words of a free inode mean nothing, so an undo need not know them.
    w[r + I.UID] = this.paths.who[Who.UID]!
    w[r + I.GID] = this.paths.who[Who.GID]!
    w[r + I.NLINK] = type === FileType.DIR ? 2 : 1
    f[(r + I.SIZE) >> 1] = 0
    w[r + I.ATIME] = w[r + I.MTIME] = w[r + I.CTIME] = seconds
    w[r + I.ATIME + 1] = w[r + I.MTIME + 1] = w[r + I.CTIME + 1] = upperWord(seconds, nanos)
    f[(r + I.BORN) >> 1] = f[(r + I.VERSION) >> 1] = this.nextNumber()
    // In a file this is a page that it does not have yet, and a free row may be left with what a directory had there.
    w[r + I.COOKIE] = type === FileType.DIR ? FIRST_COOKIE : 0
    w[r + I.AUX] = 0
    this.dirtyInode(ino)
    return ino
  }

  protected dirtyInode(ino: number): void {
    if (!this.durable) return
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
  protected plan(count: number): void {
    const commits = this.w[Head.COMMITS]!
    if (commits !== this.takenSince) this.taken = 0
    this.takenSince = commits
    this.spared = this.taken + count > modest(this.at) ? setAside(this.at) : 0
  }
  /** A page for contents, or for a map when `index` is -1. */
  private newPage(ino: number, index: number): number {
    const page = (index < 0 ? 0 : this.pageAgain()) || this.freshPage()
    if (page === 0) return 0
    const r = this.at.pageTable + page * P.WORDS
    this.set(r + P.INODE, ino)
    this.set(r + P.INDEX, index)
    this.set(r + P.PLACE, 0)
    this.w[r + P.USED] = 0
    return page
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
    if (!this.durable) return
    this.isForDisk = true
    const r = this.at.pageTable + page * P.WORDS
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
    return this.withRoom(0, this.openStep, dir, path, flags, mode)
  }
  private openStep(dir: number, path: string, flags: number, mode: number): number {
    this.begin()
    const { paths } = this
    const length = paths.put(path)
    const ino = length < 0 ? length : this.opened(paths.text, TEXT_LIMIT, dir, 0, length, flags, mode)
    if (ino < 0) return this.abort(ino)
    const handle = this.newHandle(ino, flags, this.owner)
    if (handle === 0) return this.abort(-Errno.NFILE)
    this.end()
    return handle
  }
  /** The inode that a path opens, made or emptied as asked, or -errno. Inside a change. */
  opened(view: DataView, limit: number, dir: number, at: number, length: number, flags: number, mode: number): number {
    this.created = false
    const ino = (flags & OpenFlag.CREAT) !== 0
      ? this.foundOrMade(view, limit, dir, at, length, flags, mode)
      : this.paths.find(view, limit, dir, at, length, (flags & OpenFlag.NOFOLLOW) === 0 ? 1 : 0)
    // Whoever makes a file has it open as asked, whatever its mode says.
    if (ino < 0 || this.created) return ino
    const refused = this.paths.refusal(ino, flags)
    if (refused !== 0) return refused
    if ((flags & OpenFlag.TRUNC) !== 0 && this.f[(this.inode(ino) + I.SIZE) >> 1]! > 0) this.empty(ino)
    return ino
  }
  /** Many pages take several changes, each of which leaves a shorter, whole file. The last one is not over yet. */
  private empty(ino: number): void {
    const size = (this.inode(ino) + I.SIZE) >> 1
    for (let pages = Math.ceil(this.f[size]! / PAGE); pages > STEP_PAGES; pages -= STEP_PAGES) {
      this.cut(ino, (pages - STEP_PAGES) * PAGE)
      this.finish()
    }
    this.cut(ino, 0)
  }
  /** An open file description for `owner`, or 0 when the table is full. Inside a change. */
  newHandle(ino: number, flags: number, owner: number): number {
    const handle = this.take(Head.HANDLE_FREE, Head.HANDLE_HIGH, this.at.handle, H.WORDS, this.at.handles, H.NEXT)
    if (handle === 0) return 0
    const { w } = this
    const h = this.at.handle + handle * H.WORDS
    this.set(h + H.INODE, ino)
    w[h + H.FLAGS] = flags
    w[h + H.OWNER] = owner
    w[h + H.FLOCK] = 0
    w[h + H.DIR_AT] = 0
    w[h + H.POSITION] = 0
    w[h + H.POSITION + 1] = 0
    const opens = this.inode(ino) + I.OPENS
    this.set(opens, w[opens]! + 1)
    return handle
  }

  private created = false
  /** With `O_CREAT`. A link at the end leads on, also to a name that nothing has yet. */
  private foundOrMade(view: DataView, limit: number, dir: number, at: number, length: number, flags: number, mode: number): number {
    if ((flags & OpenFlag.DIRECTORY) !== 0) return -Errno.INVAL
    const { paths } = this
    for (let links = 0; links <= LOOP_MAX; links++) {
      const parent = paths.parent(view, limit, dir, at, length)
      if (parent < 0) return parent
      // A slash at the end asks for a directory, and this makes files.
      if (this.last !== Last.NAME || paths.who[Who.SLASH_BEHIND] !== 0) return -Errno.ISDIR
      const d = paths.entry(parent)
      if (d === 0) {
        this.created = true
        return this.add(parent, FileType.FILE, mode & 0o777)
      }
      if ((flags & OpenFlag.EXCL) !== 0) return -Errno.EXIST
      const ino = this.childOf(d)
      const type = this.typeAt(ino)
      if (type === FileType.DIR) return -Errno.ISDIR
      if (type !== FileType.LINK || (flags & OpenFlag.NOFOLLOW) !== 0) return ino
      length = paths.readLink(ino)
      if (length === 0) return -Errno.NOENT
      view = paths.text
      limit = TEXT_LIMIT
      dir = parent
      at = 0
    }
    return -Errno.LOOP
  }

  /** A new inode under the name that was looked up last. */
  protected add(parent: number, type: number, mode: number): number {
    const refused = this.refuseNew(parent)
    if (refused !== 0) return refused
    if (this.isDiskFull()) return -Errno.NOSPC
    this.look()
    this.openNames()
    const ino = this.newInode(type, mode)
    if (ino === 0 || this.attach(parent, ino) === 0) return -Errno.NOSPC
    const p = this.inode(parent)
    if (type === FileType.DIR) {
      this.set(this.inode(ino) + I.PARENT, parent)
      this.set(p + I.NLINK, this.w[p + I.NLINK]! + 1)
    }
    this.renew(parent)
    return ino
  }

  /** A directory's or file's contents changed, when the clock was looked at. */
  private renew(ino: number): void {
    const r = this.inode(ino)
    this.openInode(r)
    this.setNow(r + I.MTIME)
    this.setNow(r + I.CTIME)
    this.setFloat(r + I.VERSION, this.nextNumber())
    this.dirtyInode(ino)
  }
  /** The contents changed now. */
  protected touch(ino: number): void {
    this.look()
    this.renew(ino)
  }

  /** Give the name that was looked up last to `ino`, in `parent`. The names are open. 0 when there is no room. */
  private attach(parent: number, ino: number): number {
    const w = this.w
    const d = this.take(Head.DENTRY_FREE, Head.DENTRY_HIGH, this.at.dentry, D.WORDS, this.at.dentries, D.NEXT)
    if (d === 0) return 0
    const r = this.at.dentry + d * D.WORDS
    // Of a free slot only these two mean something.
    this.set(r + D.PARENT, parent)
    this.set(r + D.NEXT, 0)
    if (!this.putName(r)) return 0
    const { who } = this.paths
    const p = this.inode(parent)
    const bucket = this.paths.bucketOf(parent, who[Who.NAME_HASH]!)
    const last = w[p + I.LAST]!
    this.openInode(p)
    w[r + D.CHILD] = ino
    w[r + D.HASH] = who[Who.NAME_HASH]!
    w[r + D.LENGTH] = who[Who.NAME_LENGTH]!
    w[r + D.COOKIE] = w[p + I.COOKIE]!
    w[r + D.PREVIOUS] = last
    w[r + D.DIRTY] = 0
    w[r + D.BUCKET_NEXT] = w[bucket]!
    this.set(bucket, d)
    this.set(last === 0 ? p + I.FIRST : this.at.dentry + last * D.WORDS + D.NEXT, d)
    this.set(p + I.LAST, d)
    this.set(p + I.COOKIE, w[p + I.COOKIE]! + 1)
    this.set(p + I.COUNT, w[p + I.COUNT]! + 1)
    this.dirtyDentry(d)
    return d
  }

  private putName(r: number): boolean {
    const { w } = this
    const { name, who } = this.paths
    const count = who[Who.NAME_WORDS]!
    if (count <= INLINE_NAME_WORDS) {
      for (let i = 0; i < count; i++) w[r + D.NAME + i] = name[i]!
      return true
    }
    let link = r + D.NAME
    for (let i = 0; i < count; i += OVERFLOW_WORDS) {
      const slot = this.take(Head.DENTRY_FREE, Head.DENTRY_HIGH, this.at.dentry, D.WORDS, this.at.dentries, D.NEXT)
      if (slot === 0) return false
      const at = this.at.dentry + slot * D.WORDS
      // The name goes over it.
      this.set(at + D.NEXT, 0)
      w[link] = slot
      link = at + O.NEXT
      w[link] = 0
      for (let j = 0; j < OVERFLOW_WORDS && i + j < count; j++) w[at + O.NAME + j] = name[i + j]!
    }
    return true
  }

  private dirtyDentry(d: number): void {
    if (!this.durable) return
    this.isForDisk = true
    const r = this.at.dentry + d * D.WORDS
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
    let link = this.paths.bucketOf(parent, w[r + D.HASH]!)
    while (w[link] !== d) link = at + w[link]! * D.WORDS + D.BUCKET_NEXT
    this.set(link, w[r + D.BUCKET_NEXT]!)
    const next = w[r + D.NEXT]!
    const previous = w[r + D.PREVIOUS]!
    this.set(previous === 0 ? p + I.FIRST : at + previous * D.WORDS + D.NEXT, next)
    this.set(next === 0 ? p + I.LAST : at + next * D.WORDS + D.PREVIOUS, previous)
    this.set(p + I.COUNT, w[p + I.COUNT]! - 1)
    if (!this.durable) return this.freeDentry(d)
    // The disk may know this name: keep the slot until a commit has written that it is gone.
    this.set(r + D.LENGTH, w[r + D.LENGTH]! | DentryFlag.GONE)
    this.dirtyDentry(d)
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
  protected releaseHandle(handle: number): void {
    const w = this.w
    const h = this.at.handle + handle * H.WORDS
    const ino = w[h + H.INODE]!
    if (w[h + H.FLOCK] !== 0) this.unlockFile(h, ino)
    this.set(h + H.INODE, 0)
    // It means nothing in a handle that is in use, so an undo need not know it.
    w[h + H.NEXT] = w[Head.HANDLE_FREE]!
    this.set(Head.HANDLE_FREE, handle)
    const r = this.inode(ino)
    this.set(r + I.OPENS, w[r + I.OPENS]! - 1)
    if (w[r + I.OPENS] === 0 && w[r + I.NLINK] === 0) this.set(Head.DYING, ino)
  }
  /** End a change that may have left a file which nothing names or holds. */
  protected endAndFree(): number {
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
  protected finishDying(): void {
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
    if (this.durable) this.dirtyInode(ino)
    else this.releaseInode(ino)
  }

  releaseInode(ino: number): void {
    const r = this.inode(ino)
    this.set(r + I.DIRTY, this.w[Head.INODE_FREE]!)
    this.set(Head.INODE_FREE, ino)
  }

  protected handleInode(handle: number): number {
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
      const n = this.consistent(r + I.SEQ, this.copyOut, ino, kept === 0 ? into : into.subarray(kept), position + kept)
      if (this.cold < 0) return kept + n
      if (this.cold <= furthest) kept += n
      furthest = Math.max(furthest, this.cold)
      const errno = this.fetch(ino, Math.ceil((position + into.length) / PAGE) - this.cold)
      if (errno < 0) return errno
    }
  }
  /** First page a read or a change found on disk only, or -1. */
  protected cold = -1

  protected copyOut(ino: number, into: Uint8Array, position: number): number {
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
    return this.withRoom(this.handleInode(handle), this.writeStep, handle, from, position)
  }

  /**
   * Try a change again once what it needs is there. A page, inode or name that waits for the disk is not free yet,
   * and a page that was saved can leave memory: with none left, ask the disk Worker, which does both. A page that is
   * only on disk is brought in first. Every try starts from the beginning, since the file may have changed. What the
   * change works on comes as `a` to `d`, as in `consistent`.
   */
  withRoom<A, B, C, Z>(ino: number, change: (a: A, b: B, c: C, d: Z) => number, a: A, b?: B, c?: C, d?: Z): number {
    let tries = 0
    let fetched = 0
    for (;;) {
      const result = change.call(this, a, b as B, c as C, d as Z)
      if (result === COLD && fetched < COLD_TRIES) {
        fetched++
        const errno = this.fetch(ino, 1)
        if (errno < 0) return errno
        continue
      }
      const crowded = result === COLD || (result === -Errno.NOSPC && this.durable)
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
  protected isDiskFull(): boolean {
    return load(this.w, Head.FULL) !== 0
  }
  /** Nothing has changed since the disk Worker found it full, so it need not look again. It does so by itself now and then. */
  private isStillFull(): boolean {
    return this.isDiskFull() && load(this.w, Head.COMMITTING) === 0 && this.w[Head.FULL_AT] === this.w[Head.CHANGES]
  }

  /** Bring `count` pages from `cold` on into memory. */
  protected fetch(ino: number, count: number): number {
    return this.loader ? this.loader.load(ino, this.cold, count) : -Errno.IO
  }

  private writeStep(handle: number, all: Uint8Array, position: number): number {
    const ino = this.handleInode(handle)
    if (ino === 0) return -Errno.BADF
    if (all.length === 0) return 0
    this.begin()
    if (this.isDiskFull()) return this.abort(-Errno.NOSPC)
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
    this.touch(ino)
    this.end()
    return from.length
  }

  /**
   * Within one page the bytes change in place, with one copy. Over several, each page is a new one, so a
   * writer that is cut short leaves the old contents whole.
   */
  protected copyIn(ino: number, from: Uint8Array, start: number, size: number): number {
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
  protected clearPastEnd(ino: number, size: number, until: number): number {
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
  protected freeReplaced(): void {
    // The last one freed is the first one taken: like this, pages that lay in a row do so again.
    for (let i = this.replaced.length - 1; i >= 0; i--) this.freePage(this.replaced[i]!)
    this.replaced.length = 0
  }

  size(handle: number): number {
    const ino = this.handleInode(handle)
    if (ino === 0) return -Errno.BADF
    const r = this.inode(ino)
    return this.consistent(r + I.SEQ, this.readFloat, r + I.SIZE)
  }

  truncate(handle: number, size: number): number {
    const ino = this.handleInode(handle)
    if (ino === 0) return -Errno.BADF
    if (size > SIZE_MOST) return -Errno.FBIG
    return this.withRoom(ino, this.truncateStep, ino, size)
  }

  private truncateStep(ino: number, size: number): number {
    const r = this.inode(ino)
    this.begin()
    if (size > this.f[(r + I.SIZE) >> 1]! && this.isDiskFull()) return this.abort(-Errno.NOSPC)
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
    if (this.durable && keep < this.w[r + I.CUT]!) this.set(r + I.CUT, keep)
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
    this.touch(ino)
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
    for (;;) {
      const ino = this.find(dir, path, follow)
      if (ino < 0) return ino
      const moved = this.paths.who[Who.MOVED]!
      const result = this.consistent(this.inode(ino) + I.SEQ, this.fill, ino, out)
      // Its number may be another file's by now.
      if (result !== TORN && load(this.w, Head.MOVED) === moved) return result
    }
  }

  fstat(handle: number, out: Stat): number {
    const ino = this.handleInode(handle)
    if (ino === 0) return -Errno.BADF
    return this.consistent(this.inode(ino) + I.SEQ, this.fill, ino, out)
  }

  inoOf(handle: number): number {
    return this.handleInode(handle) || -Errno.BADF
  }

  readdir(handle: number, cookie: number, sink: DirSink): number {
    const w = this.w
    const ino = this.handleInode(handle)
    if (ino === 0) return -Errno.BADF
    const r = this.inode(ino)
    if (w[r + I.MODE]! >>> 16 !== FileType.DIR) return -Errno.NOTDIR
    if (cookie < 1 && !sink(".", ino, FileType.DIR, 1)) return 0
    if (cookie < 2 && !sink("..", w[r + I.PARENT]!, FileType.DIR, 2)) return 0
    // Copy a batch in one consistent read, then hand it out: the sink may write guest memory.
    let after = Math.max(cookie, 2)
    const hint = this.at.handle + handle * H.WORDS + H.DIR_AT
    for (;;) {
      const batch: Listed[] = []
      this.consistent(r + I.SEQ, this.list, handle, after, batch)
      if (batch.length === 0) return 0
      for (const e of batch) {
        if (!sink(e.name, e.ino, e.type, e.cookie)) return 0
        after = e.cookie
        store(w, hint, e.d)
      }
    }
  }

  /** Fills `batch` with the entries past `after`. */
  private list(handle: number, after: number, batch: Listed[]): number {
    const { w, at } = this
    const ino = this.handleInode(handle)
    batch.length = 0
    let d = this.entryAfter(this.inode(ino), ino, after, w[at.handle + handle * H.WORDS + H.DIR_AT]!)
    while (d > 0 && batch.length < LISTED_AT_ONCE) {
      const e = at.dentry + d * D.WORDS
      const child = w[e + D.CHILD]!
      batch.push({ name: this.nameOf(d), ino: child, type: w[this.inode(child) + I.MODE]! >>> 16, cookie: w[e + D.COOKIE]!, d })
      d = w[e + D.NEXT]!
    }
    return d === TORN ? TORN : 0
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
    return this.withRoom(0, this.mkdirStep, dir, path, mode)
  }
  private mkdirStep(dir: number, path: string, mode: number): number {
    this.begin()
    const parent = this.placeFor(dir, path)
    if (parent < 0) return this.abort(parent)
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
    if (this.last !== Last.NAME) return this.abort(this.keepsDots(directory))
    const d = this.paths.entry(parent)
    if (d === 0) return this.abort(-Errno.NOENT)
    if (!this.mayChange(parent)) return this.abort(-Errno.ACCES)
    const ino = this.childOf(d)
    const isDirectory = this.typeAt(ino) === FileType.DIR
    if (isDirectory && !directory) return this.abort(-Errno.ISDIR)
    if (!isDirectory && directory) return this.abort(-Errno.NOTDIR)
    if (isDirectory && w[this.inode(ino) + I.COUNT]! > 0) return this.abort(-Errno.NOTEMPTY)
    this.openNames()
    this.openMoved()
    this.detach(d)
    this.look()
    this.unlinked(parent, ino)
    this.renew(parent)
    return this.endAndDrop(ino)
  }

  /** `parent` lost a name of `ino`. */
  private unlinked(parent: number, ino: number): void {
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
    this.setNow(r + I.CTIME)
    this.dirtyInode(ino)
  }

  rename(fromDir: number, from: string, toDir: number, to: string): number {
    const result = this.renameStep(fromDir, from, toDir, to)
    if (result !== -Errno.NOSPC || !this.durable) return result
    return this.withRoom(0, this.renameStep, fromDir, from, toDir, to)
  }
  private renameStep(fromDir: number, from: string, toDir: number, to: string): number {
    const w = this.w
    this.begin()
    const source = this.parentOf(fromDir, from)
    if (source < 0) return this.abort(source)
    if (this.last !== Last.NAME) return this.abort(-Errno.BUSY)
    const d = this.paths.entry(source)
    if (d === 0) return this.abort(-Errno.NOENT)
    const ino = this.childOf(d)
    const isDirectory = this.typeAt(ino) === FileType.DIR
    // From here on the name that was looked up last is the new one.
    const target = this.parentOf(toDir, to)
    if (target < 0) return this.abort(target)
    if (this.last !== Last.NAME) return this.abort(-Errno.BUSY)
    for (let up = target; isDirectory && up !== ROOT_INO; up = w[this.inode(up) + I.PARENT]!) if (up === ino) return this.abort(-Errno.INVAL)
    const over = this.paths.entry(target)
    const old = over === 0 ? 0 : this.childOf(over)
    if (old === ino) return this.abort(0)
    if (old !== 0) {
      const oldIsDirectory = this.typeAt(old) === FileType.DIR
      if (oldIsDirectory && !isDirectory) return this.abort(-Errno.ISDIR)
      if (!oldIsDirectory && isDirectory) return this.abort(-Errno.NOTDIR)
      if (oldIsDirectory && w[this.inode(old) + I.COUNT]! > 0) return this.abort(-Errno.NOTEMPTY)
    }
    const refused = this.mayChange(source) ? this.refuseNew(target) : -Errno.ACCES
    if (refused !== 0) return this.abort(refused)
    this.openNames()
    this.openMoved()
    // First, because it must not get the slot of a name that goes: see `take`.
    if (this.attach(target, ino) === 0) return this.abort(-Errno.NOSPC)
    this.detach(d)
    if (over !== 0) this.detach(over)
    this.look()
    const r = this.inode(ino)
    this.openInode(r)
    this.setNow(r + I.CTIME)
    this.dirtyInode(ino)
    if (isDirectory && source !== target) {
      this.set(r + I.PARENT, target)
      this.set(this.inode(source) + I.NLINK, w[this.inode(source) + I.NLINK]! - 1)
      this.set(this.inode(target) + I.NLINK, w[this.inode(target) + I.NLINK]! + 1)
    }
    this.renew(source)
    if (target !== source) this.renew(target)
    if (old === 0) return this.end()
    this.unlinked(target, old)
    return this.endAndDrop(old)
  }

  link(fromDir: number, from: string, toDir: number, to: string): number {
    const result = this.linkStep(fromDir, from, toDir, to)
    if (result !== -Errno.NOSPC || !this.durable) return result
    return this.withRoom(0, this.linkStep, fromDir, from, toDir, to)
  }
  private linkStep(fromDir: number, from: string, toDir: number, to: string): number {
    this.begin()
    const ino = this.find(fromDir, from, false)
    if (ino < 0) return this.abort(ino)
    const r = this.inode(ino)
    if (this.typeAt(ino) === FileType.DIR) return this.abort(-Errno.PERM)
    const parent = this.placeFor(toDir, to)
    if (parent < 0) return this.abort(parent)
    const refused = this.refuseNew(parent)
    if (refused !== 0) return this.abort(refused)
    if (this.isDiskFull()) return this.abort(-Errno.NOSPC)
    this.openNames()
    if (this.attach(parent, ino) === 0) return this.abort(-Errno.NOSPC)
    this.look()
    this.openInode(r)
    this.set(r + I.NLINK, this.w[r + I.NLINK]! + 1)
    this.setNow(r + I.CTIME)
    this.dirtyInode(ino)
    this.renew(parent)
    return this.end()
  }

  symlink(target: string, dir: number, path: string): number {
    if (target.length > PAGE) return -Errno.INVAL
    return this.withRoom(0, this.symlinkStep, target, dir, path)
  }

  private symlinkStep(target: string, dir: number, path: string): number {
    this.begin()
    const parent = this.placeFor(dir, path)
    if (parent < 0) return this.abort(parent)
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
    const result = this.consistent(Head.NAMES, this.linkText, dir, path)
    return result < 0 ? result : this.said
  }
  /** What the last look that answers a text found. */
  protected said = ""
  private linkText(dir: number, path: string): number {
    const ino = this.find(dir, path, false)
    if (ino < 0) return ino
    if (this.typeAt(ino) !== FileType.LINK) return -Errno.INVAL
    const { paths } = this
    const length = paths.readLink(ino)
    this.said = ""
    for (let i = 0; i < length; i++) this.said += String.fromCharCode(paths.text.getUint8(i))
    return 0
  }

  /** As `utimensat` on Linux: only the owner may set any time, and whoever may write a file may set both to now. */
  utimes(handle: number, atime: Time | undefined, mtime: Time | undefined): number {
    const ino = this.handleInode(handle)
    if (ino === 0) return -Errno.BADF
    if (!atime && !mtime) return 0
    this.begin()
    const r = this.inode(ino)
    if (!this.owns(r)) {
      const isTouch = atime?.nanos === NOW.nanos && mtime?.nanos === NOW.nanos
      if (!isTouch) return this.abort(-Errno.PERM)
      if (!this.may(ino, May.WRITE)) return this.abort(-Errno.ACCES)
    }
    this.look()
    this.openInode(r)
    this.setAsked(r + I.ATIME, atime)
    this.setAsked(r + I.MTIME, mtime)
    this.setNow(r + I.CTIME)
    this.dirtyInode(ino)
    return this.end()
  }
  private setAsked(address: number, time: Time | undefined): void {
    if (!time) return
    if (time.nanos === NOW.nanos) this.setNow(address)
    else this.setTime(address, time.seconds, time.nanos)
  }
  /** Whether the user is root, or the one whose inode this is. */
  private owns(record: number): boolean {
    return this.uid === 0 || this.uid === this.w[record + I.UID]
  }

  chmod(dir: number, path: string, mode: number): number {
    this.begin()
    const ino = this.find(dir, path, true)
    if (ino < 0) return this.abort(ino)
    const r = this.inode(ino)
    if (!this.owns(r)) return this.abort(-Errno.PERM)
    const old = this.w[r + I.MODE]!
    this.openInode(r)
    if (old >>> 16 === FileType.DIR && ((old ^ mode) & SEARCH_BITS) !== 0) this.openMoved()
    this.set(r + I.MODE, (old & ~PERMISSIONS) | (mode & PERMISSIONS))
    this.look()
    this.setNow(r + I.CTIME)
    this.dirtyInode(ino)
    return this.end()
  }
  chown(dir: number, path: string, uid: number, gid: number): number {
    this.begin()
    const ino = this.find(dir, path, true)
    if (ino < 0) return this.abort(ino)
    if (this.uid !== 0) return this.abort(-Errno.PERM)
    const r = this.inode(ino)
    this.openInode(r)
    if (this.w[r + I.MODE]! >>> 16 === FileType.DIR) this.openMoved()
    this.set(r + I.UID, uid)
    this.set(r + I.GID, gid)
    this.look()
    this.setNow(r + I.CTIME)
    this.dirtyInode(ino)
    return this.end()
  }

  flock(handle: number, kind: number): number {
    const ino = this.handleInode(handle)
    if (ino === 0) return -Errno.BADF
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
    this.begin()
    this.paths.nameIt(name)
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
