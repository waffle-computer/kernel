import { FileType, ROOT_INO } from "../store.ts"
import { DentryField as D, DentryFlag, DIRECT_PAGES, END, Head, INLINE_NAME_WORDS, InodeField as I, Layout, NO_CUT, OVERFLOW_WORDS, OverflowField as O, PAGE, PAGE_WORDS, PageField as P, PageState } from "./layout.ts"
import { generationOf, LogBody, LogFile, LogWriter, openLog } from "./log-file.ts"
import { SharedLock } from "./lock.ts"

const Record = { DROP: 1, INODE: 2, ENTRY: 3, UNENTRY: 4, PAGE: 5 } as const
/** Words of an inode as the log keeps them: mode to ctime, then cookie, parent and cut. */
const INODE_KEPT = I.CTIME + 2
const INODE_RECORD = 2 + INODE_KEPT + 3
/** Start a new log when this one is larger than this and mostly old news. */
export const CHECKPOINT_BYTES = 32 << 20

interface Copy {
  readonly page: number
  readonly ino: number
  readonly index: number
  readonly bytes: number
}

/**
 * The one owner of the disk. A commit takes every change since the last one as final states, so a file that
 * came and went between two commits costs nothing. It holds the lock only to note what changed; pages it
 * still has to copy are frozen, and a program that changes one meanwhile gets a new page.
 *
 * Its own changes are not in the undo log: if this Worker dies, the volume ends, as it does today.
 */
export class SharedDisk {
  private readonly w: Int32Array
  private readonly bytes: Uint8Array
  private readonly f: Float64Array
  private readonly lock: SharedLock
  private meta = new Int32Array(1 << 14)
  private metaUsed = 0
  /** For the report: time the lock was held, and everything outside the disk's own calls. */
  lockMs = 0
  commits = 0
  checkpoints = 0
  checkpointAt = CHECKPOINT_BYTES

  constructor(
    readonly memory: SharedArrayBuffer,
    readonly at: Layout,
    owner: number,
    public log: LogWriter,
    private spare: LogFile | undefined,
    private generation: number,
  ) {
    this.w = new Int32Array(memory)
    this.f = new Float64Array(memory)
    this.bytes = new Uint8Array(memory)
    this.lock = new SharedLock(this.w, owner)
  }

  /** Write everything that changed, flush once, and answer every sync that asked before the start. */
  commit(): number {
    const w = this.w
    if (w[Head.SYNC_ERRNO] !== 0) return this.answer(Atomics.load(w, Head.SYNC_WANT))
    const want = Atomics.load(w, Head.SYNC_WANT)
    const copies = this.freeze()
    if (!copies) return this.answer(want)
    try {
      this.writeGroup(copies)
      this.thaw(copies)
      this.log.flush()
      this.commits++
      Atomics.add(w, Head.COMMITS, 1)
    } catch (error) {
      // As today, a failed write or flush is final: nobody can say what reached the disk.
      Atomics.store(w, Head.SYNC_ERRNO, 1)
      console.error("commit failed", error)
    }
    Atomics.store(w, Head.COMMITTING, 0)
    this.answer(want)
    if (this.spare && this.log.end > this.checkpointAt && w[Head.SYNC_ERRNO] === 0) this.checkpoint()
    return 0
  }

  private answer(want: number): number {
    Atomics.store(this.w, Head.SYNC_DONE, want)
    Atomics.notify(this.w, Head.SYNC_DONE)
    return 0
  }

  // ---- Under the lock ----

  private freeze(): Copy[] | undefined {
    const w = this.w
    this.lock.take()
    const started = performance.now()
    const dirty = w[Head.DIRTY_INODES] !== END || w[Head.DIRTY_DENTRIES] !== END || w[Head.DIRTY_PAGES] !== END
    if (!dirty) {
      this.lock.drop()
      return undefined
    }
    Atomics.store(w, Head.COMMITTING, 1)
    this.metaUsed = 0
    this.takeDentries()
    this.takeInodes()
    const copies = this.takePages()
    this.lockMs += performance.now() - started
    this.lock.drop()
    return copies
  }

  private room(words: number): number {
    const at = this.metaUsed
    if (at + words > this.meta.length) {
      const larger = new Int32Array(Math.max(this.meta.length * 2, at + words))
      larger.set(this.meta)
      this.meta = larger
    }
    this.metaUsed = at + words
    return at
  }

  private takeInodes(): void {
    const w = this.w
    let ino = w[Head.DIRTY_INODES]!
    while (ino !== END) {
      const r = this.at.inode + ino * I.WORDS
      const next = w[r + I.DIRTY]!
      w[r + I.DIRTY] = 0
      const live = w[r + I.MODE] !== 0 && w[r + I.NLINK] !== 0
      if (live) this.putInode(ino, r)
      else if (w[r + I.SAVED] === 1) this.meta.set([Record.DROP, ino], this.room(2))
      w[r + I.SAVED] = live ? 1 : 0
      if (w[r + I.MODE] === 0) {
        w[r + I.DIRTY] = w[Head.INODE_FREE]!
        w[Head.INODE_FREE] = ino
      }
      ino = next
    }
    w[Head.DIRTY_INODES] = END
  }

  private putInode(ino: number, r: number): void {
    const w = this.w
    const at = this.room(INODE_RECORD)
    const m = this.meta
    m[at] = Record.INODE
    m[at + 1] = ino
    for (let i = 0; i < INODE_KEPT; i++) m[at + 2 + i] = w[r + i]!
    m[at + 2 + INODE_KEPT] = w[r + I.COOKIE]!
    m[at + 3 + INODE_KEPT] = w[r + I.PARENT]!
    m[at + 4 + INODE_KEPT] = w[r + I.CUT]!
    w[r + I.CUT] = NO_CUT
  }

  private takeDentries(): void {
    const w = this.w
    let d = w[Head.DIRTY_DENTRIES]!
    while (d !== END) {
      const r = this.at.dentry + d * D.WORDS
      const next = w[r + D.DIRTY]!
      const flags = w[r + D.LENGTH]!
      w[r + D.DIRTY] = 0
      if ((flags & DentryFlag.GONE) === 0) {
        this.putEntry(r)
        w[r + D.LENGTH] = flags | DentryFlag.SAVED
      } else {
        if ((flags & DentryFlag.SAVED) !== 0) this.meta.set([Record.UNENTRY, w[r + D.PARENT]!, w[r + D.COOKIE]!], this.room(3))
        this.freeDentry(d, r)
      }
      d = next
    }
    w[Head.DIRTY_DENTRIES] = END
  }

  private putEntry(r: number): void {
    const w = this.w
    const length = w[r + D.LENGTH]! & 0xffff
    const count = (length + 3) >> 2
    const at = this.room(5 + count)
    const m = this.meta
    m[at] = Record.ENTRY
    m[at + 1] = w[r + D.PARENT]!
    m[at + 2] = w[r + D.COOKIE]!
    m[at + 3] = w[r + D.CHILD]!
    m[at + 4] = length
    if (count <= INLINE_NAME_WORDS) {
      for (let i = 0; i < count; i++) m[at + 5 + i] = w[r + D.NAME + i]!
      return
    }
    let slot = w[r + D.NAME]!
    for (let i = 0; i < count; i++) {
      if (i > 0 && i % OVERFLOW_WORDS === 0) slot = w[this.at.dentry + slot * D.WORDS + O.NEXT]!
      m[at + 5 + i] = w[this.at.dentry + slot * D.WORDS + O.NAME + (i % OVERFLOW_WORDS)]!
    }
  }

  private freeDentry(d: number, r: number): void {
    const w = this.w
    const long = (w[r + D.LENGTH]! & 0xffff) > INLINE_NAME_WORDS * 4
    for (let slot = long ? w[r + D.NAME]! : 0; slot !== 0; ) {
      const next = w[this.at.dentry + slot * D.WORDS + O.NEXT]!
      this.freeSlot(slot)
      slot = next
    }
    this.freeSlot(d)
  }

  private freeSlot(d: number): void {
    const w = this.w
    Atomics.store(w, this.at.dentry + d * D.WORDS + D.PARENT, 0)
    Atomics.store(w, this.at.dentry + d * D.WORDS + D.NEXT, w[Head.DENTRY_FREE]!)
    w[Head.DENTRY_FREE] = d
  }

  private takePages(): Copy[] {
    const w = this.w
    const copies: Copy[] = []
    let page = w[Head.DIRTY_PAGES]!
    while (page !== END) {
      const r = this.at.pageTable + page * P.WORDS
      const next = w[r + P.NEXT]!
      const ino = w[r + P.INODE]!
      const index = w[r + P.INDEX]!
      const size = this.f[(this.at.inode + ino * I.WORDS + I.SIZE) >> 1]!
      const unnamed = w[this.at.inode + ino * I.WORDS + I.NLINK] === 0
      if ((w[r + P.STATE]! & PageState.DROPPED) !== 0) this.freePage(page, r)
      else if (unnamed) w[r + P.STATE] = 0
      else {
        w[r + P.STATE] = PageState.FROZEN
        copies.push({ page, ino, index, bytes: Math.min(PAGE, size - index * PAGE) })
      }
      page = next
    }
    w[Head.DIRTY_PAGES] = END
    w[Head.DIRTY_PAGE_COUNT] = 0
    return copies
  }

  private freePage(page: number, r: number): void {
    const w = this.w
    w[r + P.STATE] = 0
    w[r + P.NEXT] = w[Head.PAGE_FREE]!
    w[Head.PAGE_FREE] = page
    w[Head.PAGES_LEFT] = w[Head.PAGES_LEFT]! + 1
  }

  /** The copies are written: programs may change these pages in place again. */
  private thaw(copies: readonly Copy[]): void {
    const w = this.w
    this.lock.take()
    const started = performance.now()
    for (const { page } of copies) {
      const r = this.at.pageTable + page * P.WORDS
      if ((w[r + P.STATE]! & PageState.DROPPED) !== 0) this.freePage(page, r)
      else w[r + P.STATE] = 0
    }
    this.lockMs += performance.now() - started
    this.lock.drop()
  }

  // ---- Outside the lock ----

  private readonly words2 = new Int32Array(1)
  private writeGroup(copies: readonly Copy[]): void {
    const log = this.log
    this.words2[0] = this.metaUsed
    log.put(this.words2, 1)
    log.put(this.meta, this.metaUsed)
    const words = new Int32Array(log.chunk.buffer)
    for (const { page, ino, index, bytes } of copies) {
      const at = log.reserve(16 + bytes)
      words[at >> 2] = Record.PAGE
      words[(at >> 2) + 1] = ino
      words[(at >> 2) + 2] = index
      words[(at >> 2) + 3] = bytes
      const from = (this.at.page + page * PAGE_WORDS) * 4
      log.chunk.set(this.bytes.subarray(from, from + bytes), at + 16)
    }
    log.writeLast()
  }

  /**
   * Write the whole state as the first group of the other file, then go on there. Until that group is
   * flushed the old file is the newest whole one, so a crash at any point finds one of the two.
   */
  checkpoint(): void {
    const w = this.w
    const old = this.log.file
    this.lock.take()
    this.metaUsed = 0
    const copies: Copy[] = []
    for (let ino = ROOT_INO; ino < w[Head.INODE_HIGH]!; ino++) {
      const r = this.at.inode + ino * I.WORDS
      if (w[r + I.MODE] === 0 || w[r + I.NLINK] === 0) continue
      this.putWhole(ino, r, copies)
    }
    // Pages must not change while they are copied: this is the simple version, which holds the lock.
    try {
      this.log = LogWriter.create(this.spare!, ++this.generation)
      this.writeGroup(copies)
      this.log.flush()
      this.clearDirty()
      this.spare = old
      this.checkpoints++
    } catch (error) {
      Atomics.store(w, Head.SYNC_ERRNO, 1)
      console.error("checkpoint failed", error)
    }
    this.lock.drop()
  }

  private putWhole(ino: number, r: number, copies: Copy[]): void {
    const w = this.w
    this.putInode(ino, r)
    w[r + I.SAVED] = 1
    if (w[r + I.MODE]! >>> 16 === FileType.DIR) {
      for (let d = w[r + I.FIRST]!; d !== 0; d = w[this.at.dentry + d * D.WORDS + D.NEXT]!) {
        this.putEntry(this.at.dentry + d * D.WORDS)
        w[this.at.dentry + d * D.WORDS + D.LENGTH]! |= DentryFlag.SAVED
      }
      return
    }
    const size = this.f[(r + I.SIZE) >> 1]!
    eachPage(w, this.at, r, size, (page, index) => void copies.push({ page, ino, index, bytes: Math.min(PAGE, size - index * PAGE) }))
  }

  /** All live state was just written: what is still listed as changed is only what went away. */
  private clearDirty(): void {
    this.takeDentries()
    this.takeInodes()
    for (const { page } of this.takePages()) this.w[this.at.pageTable + page * P.WORDS + P.STATE] = 0
  }
}

function eachPage(w: Int32Array, at: Layout, r: number, size: number, use: (page: number, index: number) => void): void {
  const pages = Math.ceil(size / PAGE)
  const map = (pointer: number, index: number): number => {
    const page = w[pointer]!
    return page === 0 ? 0 : w[at.page + page * PAGE_WORDS + index]!
  }
  for (let index = 0; index < pages; index++) {
    const rest = index - DIRECT_PAGES
    let page = 0
    if (rest < 0) page = w[r + I.DIRECT + index]!
    else if (rest < PAGE_WORDS) page = map(r + I.INDIRECT, rest)
    else {
      const middle = map(r + I.DOUBLE, Math.floor((rest - PAGE_WORDS) / PAGE_WORDS))
      page = middle === 0 ? 0 : w[at.page + middle * PAGE_WORDS + ((rest - PAGE_WORDS) % PAGE_WORDS)]!
    }
    if (page > 0) use(page, index)
  }
}

// ---- Mounting ----

interface SavedInode {
  kept: Int32Array
  cookie: number
  parent: number
  readonly entries: Map<number, { child: number; name: Uint8Array }>
  readonly pages: Map<number, Uint8Array>
}
export type SavedState = Map<number, SavedInode>

function applyGroup(state: SavedState, bodies: readonly LogBody[]): void {
  const total = bodies.reduce((sum, body) => sum + body.words.length, 0)
  const words = new Int32Array(total)
  let to = 0
  for (const body of bodies) {
    words.set(body.words, to)
    to += body.words.length
  }
  const bytes = new Uint8Array(words.buffer)
  const metaEnd = 1 + words[0]!
  // What went away first: the same inode number may come back in the same group.
  for (let at = 1; at < metaEnd; at += lengthOf(words, at)) {
    if (words[at] === Record.DROP) state.delete(words[at + 1]!)
    if (words[at] === Record.UNENTRY) state.get(words[at + 1]!)?.entries.delete(words[at + 2]!)
  }
  for (let at = 1; at < metaEnd; at += lengthOf(words, at)) if (words[at] === Record.INODE) applyInode(state, words, at)
  for (let at = 1; at < metaEnd; at += lengthOf(words, at)) {
    if (words[at] !== Record.ENTRY) continue
    const from = (at + 5) * 4
    state.get(words[at + 1]!)!.entries.set(words[at + 2]!, { child: words[at + 3]!, name: bytes.slice(from, from + words[at + 4]!) })
  }
  for (let at = metaEnd; at < words.length; ) {
    const length = words[at + 3]!
    state.get(words[at + 1]!)!.pages.set(words[at + 2]!, bytes.subarray((at + 4) * 4, (at + 4) * 4 + length))
    at += 4 + ((length + 3) >> 2)
  }
}

function lengthOf(words: Int32Array, at: number): number {
  switch (words[at]) {
    case Record.DROP: return 2
    case Record.INODE: return INODE_RECORD
    case Record.UNENTRY: return 3
    case Record.ENTRY: return 5 + ((words[at + 4]! + 3) >> 2)
    default: throw new Error(`log record ${words[at]} at ${at}`)
  }
}

function applyInode(state: SavedState, words: Int32Array, at: number): void {
  const ino = words[at + 1]!
  const old = state.get(ino)
  const inode = old ?? { kept: words, cookie: 0, parent: 0, entries: new Map(), pages: new Map() }
  inode.kept = words.slice(at + 2, at + 2 + INODE_KEPT)
  inode.cookie = words[at + 2 + INODE_KEPT]!
  inode.parent = words[at + 3 + INODE_KEPT]!
  const cut = words[at + 4 + INODE_KEPT]!
  if (old && cut !== NO_CUT) for (const index of [...inode.pages.keys()]) if (index >= cut) inode.pages.delete(index)
  state.set(ino, inode)
}

/** Read what the newest whole log says. Undefined when neither file has a commit. */
export function mount(files: readonly [LogFile, LogFile]): { state: SavedState; log: LogWriter; spare: LogFile; generation: number; groups: number } | undefined {
  const newestFirst = files.map((file) => ({ file, generation: generationOf(file) })).sort((a, b) => b.generation - a.generation)
  for (const { file, generation } of newestFirst) {
    if (generation < 0) continue
    const state: SavedState = new Map()
    const opened = openLog(file, (bodies) => applyGroup(state, bodies))
    // A new file without one whole group is a checkpoint that was cut short: the other file still counts.
    if (opened.groups === 0) continue
    return { state, log: opened.writer, spare: file === files[0] ? files[1] : files[0], generation, groups: opened.groups }
  }
  return undefined
}

/** Fill formatted shared memory from what the log said. */
export function restore(memory: SharedArrayBuffer, at: Layout, state: SavedState, attach: (parent: number, child: number, name: Uint8Array, cookie: number) => void): void {
  const w = new Int32Array(memory)
  const bytes = new Uint8Array(memory)
  const high = Math.max(ROOT_INO, ...state.keys()) + 1
  w[Head.INODE_HIGH] = high
  for (const [ino, inode] of state) {
    const r = at.inode + ino * I.WORDS
    w.set(inode.kept, r)
    w[r + I.PARENT] = inode.parent
    w[r + I.CUT] = NO_CUT
    w[r + I.SAVED] = 1
    for (const [index, data] of inode.pages) bytes.set(data, (at.page + restorePage(w, at, r, ino, index) * PAGE_WORDS) * 4)
  }
  for (const [ino, inode] of state) {
    for (const cookie of [...inode.entries.keys()].sort((a, b) => a - b)) attach(ino, inode.entries.get(cookie)!.child, inode.entries.get(cookie)!.name, cookie)
    w[at.inode + ino * I.WORDS + I.COOKIE] = inode.cookie
  }
  for (let ino = high - 1; ino > ROOT_INO; ino--) {
    if (state.has(ino)) continue
    w[at.inode + ino * I.WORDS + I.DIRTY] = w[Head.INODE_FREE]!
    w[Head.INODE_FREE] = ino
  }
}

function restorePage(w: Int32Array, at: Layout, r: number, ino: number, index: number): number {
  const fresh = (which: number): number => {
    const page = w[Head.PAGE_HIGH]!
    if (page >= at.pages) throw new Error("the volume is larger than the page cache")
    w[Head.PAGE_HIGH] = page + 1
    w[Head.PAGES_LEFT]!--
    w[at.pageTable + page * P.WORDS + P.INODE] = ino
    w[at.pageTable + page * P.WORDS + P.INDEX] = which
    return page
  }
  const map = (pointer: number, within: number): number => {
    if (w[pointer] === 0) w[pointer] = fresh(-1)
    return at.page + w[pointer]! * PAGE_WORDS + within
  }
  const rest = index - DIRECT_PAGES
  let slot = r + I.DIRECT + index
  if (rest >= 0 && rest < PAGE_WORDS) slot = map(r + I.INDIRECT, rest)
  if (rest >= PAGE_WORDS) slot = map(map(r + I.DOUBLE, Math.floor((rest - PAGE_WORDS) / PAGE_WORDS)), (rest - PAGE_WORDS) % PAGE_WORDS)
  w[slot] = fresh(index)
  return w[slot]!
}
