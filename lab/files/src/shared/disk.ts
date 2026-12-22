import { Errno, FileType } from "../store.ts"
import { Checkpoint } from "./checkpoint.ts"
import { failForGood } from "./disk-state.ts"
import { DentryField as D, DentryFlag, DIRECT_PAGES, END, Head, INLINE_NAME_WORDS, InodeField as I, type Layout, LoadField, LoadState, NAME_LENGTH, NO_CUT, OverflowField as O, PAGE, PAGE_WORDS, PageField as P, PageState } from "./layout.ts"
import { SharedLock } from "./lock.ts"
import { checksum } from "./log-file.ts"
import type { Places } from "./places.ts"
import { PlacedRun, putEntry, putInode, putText, Record, Words } from "./records.ts"
import { SegmentLog, writeRoot } from "./segment-log.ts"
import { NotWritten, SEGMENT, SEGMENT_BLOCKS, type Space, writeAll } from "./space.ts"

/** Start a new log once this one has grown by this much, and by at least as much as names and metadata take. */
export const CHECKPOINT_BYTES = 4 << 20
/** Consecutive pages that one load brings in, at most. */
const LOAD_AHEAD = 64
/** Wait this long before a disk that had no room is asked again, then twice as long, up to the most. */
const RETRY_MS = 1000
const RETRY_MOST_MS = 30_000

interface Copy {
  readonly page: number
  readonly ino: number
  readonly index: number
  /** False for an open file without a name: its pages may leave memory, but the log does not mention them. */
  readonly named: boolean
}
interface Written {
  readonly blocks: Int32Array
  readonly sums: Int32Array
}

const NOTHING: Written = { blocks: new Int32Array(0), sums: new Int32Array(0) }

/**
 * The one owner of the disk. A commit takes every change since the last one as final states, so a file that came and
 * went between two commits costs nothing. Contents go to free blocks and stay there; the log only gets names, metadata
 * and the places of contents with their checksums. Both are in one file, so one flush saves both, in any order: a
 * mount that finds the last group without its contents leaves that group out.
 *
 * It holds the lock only to note what changed. Pages it still has to copy are frozen, and a program that changes one
 * meanwhile gets a new page. Its own changes are not in the undo log: if this Worker dies, the volume ends, as today.
 */
export class SharedDisk {
  private readonly w: Int32Array
  private readonly bytes: Uint8Array
  private readonly lock: SharedLock
  /** For the report: time the lock was held, and time spent in the disk's own calls. */
  lockMs = 0
  private lockMostMs = 0
  private writeMs = 0
  private flushMs = 0
  private written = 0
  commits = 0
  checkpoints = 0
  checkpointAt = CHECKPOINT_BYTES
  /** Bytes the log had when it began: about what one more would need. */
  base = 0
  private next: Checkpoint | undefined
  /** A checkpoint that found no room waits until the log is this long. */
  private notBefore = 0
  /** Segments of the log before this one. The next flush makes them free. */
  private retired: readonly number[] = []

  constructor(
    memory: SharedArrayBuffer,
    readonly at: Layout,
    owner: number,
    readonly space: Space,
    readonly places: Places,
    public log: SegmentLog,
    private generation: number,
  ) {
    this.w = new Int32Array(memory, at.base * 4)
    this.bytes = new Uint8Array(memory, at.base * 4)
    this.lock = new SharedLock(this.w, owner)
  }

  // ---- A commit ----

  /** Names and metadata taken from memory and not yet on disk. More than one entry after a commit that the disk did not take. */
  private readonly batches: Int32Array[] = []
  /** Files, each with the page from which on they lost their blocks, in the order it happened. */
  private readonly cuts: number[] = []
  /** Called after waiting programs got their pages, also in the middle of a commit, and after syncs got their answer. */
  onAnswered: () => void = () => {}
  retryAt = 0
  private retryMs = RETRY_MS
  /** The disk did not take a commit, or has no room for more. It is asked again at `retryAt`. */
  get isRefusing(): boolean {
    return this.w[Head.FULL] !== 0 && this.w[Head.FAILED] === 0
  }

  /** Write everything that changed, flush once, and answer every sync that asked before the start. */
  commit(): number {
    const w = this.w
    const want = Atomics.load(w, Head.SYNC_WANT)
    if (w[Head.FAILED] !== 0) return this.answer(want)
    const copies = this.freeze()
    if (copies.length > 0 || this.batches.length > 0) this.save(copies)
    // Only files without a name were closed: nothing on disk mentions them.
    else if (this.cuts.length > 0) this.release(this.settle([], NOTHING))
    if (this.isRefusing && w[Head.SYNC_ERRNO] === 0) this.refuse(this.space.ensure(this.at.pages))
    this.planRetry()
    Atomics.store(w, Head.COMMITTING, 0)
    this.makeRoom()
    this.note()
    return this.answer(want)
  }

  private save(copies: readonly Copy[]): void {
    let written: Written
    try {
      written = this.write(copies)
    } catch (error) {
      if (!(error instanceof NotWritten)) throw error
      this.postpone(copies, error)
      return
    }
    // Before any of these pages can be changed again: programs may fill all pages before the next commit, and what they
    // were told is written must fit on the disk. With less room than that, calls that add something fail from now on.
    this.space.reserve = 2 + Math.ceil(this.log.length / SEGMENT)
    this.refuse(this.space.ensure(this.at.pages))
    this.thaw(copies, written.blocks)
    const freed = this.settle(copies, written)
    if (!this.flush()) return
    this.commits++
    Atomics.add(this.w, Head.COMMITS, 1)
    Atomics.store(this.w, Head.SYNC_ERRNO, 0)
    // Only now does nothing on disk name these any more.
    this.release(freed)
    this.space.shrink(this.at.pages)
  }

  /** Let calls that add something fail with `errno`, or go on. */
  private refuse(errno: number): void {
    const w = this.w
    w[Head.FULL_AT] = Atomics.load(w, Head.CHANGES)
    Atomics.store(w, Head.FULL, errno)
  }

  private planRetry(): void {
    if (!this.isRefusing) {
      this.retryMs = RETRY_MS
      return
    }
    this.retryAt = performance.now() + this.retryMs
    this.retryMs = Math.min(this.retryMs * 2, RETRY_MOST_MS)
  }

  private release(blocks: readonly number[]): void {
    for (const block of blocks) this.space.release(block)
  }

  private write(copies: readonly Copy[]): Written {
    const started = performance.now()
    const fresh = new Words()
    const written = this.writeContents(copies, fresh)
    const group = this.batches.concat(fresh.taken())
    try {
      if (group.some((words) => words.length > 0)) this.append(group)
    } catch (error) {
      for (const block of written.blocks) this.space.release(block)
      throw error
    } finally {
      this.writeMs += performance.now() - started
    }
    return written
  }

  /** While a new log is being made, it gets every group too: whatever it has already copied may just have changed. */
  private append(group: readonly Int32Array[]): void {
    const { length } = this.log
    this.log.append(group)
    this.written += this.log.length - length
    if (!this.next) return
    try {
      this.next.log.append(group)
    } catch (error) {
      this.abandon(error)
    }
  }

  private readonly staging = new Uint8Array(SEGMENT)
  private readonly stagingWords = new Int32Array(this.staging.buffer)
  /** Copy the pages to free blocks, as few runs as possible, and list where they went. */
  private writeContents(copies: readonly Copy[], fresh: Words): Written {
    const blocks = new Int32Array(copies.length)
    const sums = new Int32Array(copies.length)
    const list = new PlacedRun(fresh, Record.FRESH)
    let done = 0
    try {
      while (done < copies.length) {
        const run = this.space.take(copies.length - done)
        for (let i = 0; i < run.count; i++) blocks[done + i] = run.block + i
        this.writeRun(copies, done, run.count, run.block, sums)
        done += run.count
        // Whoever needs a page from disk should not have to wait for all of a large commit.
        this.serveLoads(false)
      }
    } catch (error) {
      for (const block of blocks) if (block !== 0) this.space.release(block)
      throw error
    }
    for (const [i, { ino, index, named }] of copies.entries()) if (named) list.add(ino, index, blocks[i]!, sums[i]!)
    return { blocks, sums }
  }

  private writeRun(copies: readonly Copy[], first: number, count: number, block: number, sums: Int32Array): void {
    for (let i = 0; i < count; i++) {
      const from = (this.at.page + copies[first + i]!.page * PAGE_WORDS) * 4
      this.staging.set(this.bytes.subarray(from, from + PAGE), i * PAGE)
      sums[first + i] = checksum(this.stagingWords, i * PAGE_WORDS, (i + 1) * PAGE_WORDS, block + i)
    }
    writeAll(this.space.file, this.staging.subarray(0, count * PAGE), block * PAGE)
    this.written += count * PAGE
  }

  /** The group is written: from now on these are the places. Returns the blocks that no file has any more. */
  private settle(copies: readonly Copy[], { blocks, sums }: Written): number[] {
    const freed: number[] = []
    const free = (block: number): void => void freed.push(block)
    for (let i = 0; i < this.cuts.length; i += 2) this.places.cut(this.cuts[i]!, this.cuts[i + 1]!, free)
    for (const [i, { ino, index }] of copies.entries()) {
      const old = this.places.set(ino, index, blocks[i]!, sums[i]!)
      if (old !== 0) freed.push(old)
    }
    this.cuts.length = 0
    this.batches.length = 0
    return freed
  }

  /** False when it failed. That is final, as today: nobody can say what reached the disk. */
  private flush(): boolean {
    const started = performance.now()
    try {
      this.space.file.flush()
    } catch (error) {
      failForGood(this.w)
      console.error("flush failed", error)
      return false
    } finally {
      const took = performance.now() - started
      this.flushMs += took
      this.w[Head.FLUSH_MAX_US] = Math.max(this.w[Head.FLUSH_MAX_US]!, took * 1000)
    }
    // The record that names the current log is on disk now, whatever became of it before.
    for (const segment of this.retired) this.space.freeSegment(segment)
    this.retired = []
    return true
  }

  /**
   * The disk did not take the commit, although the file had grown for it. Nothing that was saved has changed, and
   * everything else stays in memory for another try. Until one succeeds, every sync says why.
   */
  private postpone(copies: readonly Copy[], error: NotWritten): void {
    const w = this.w
    this.abandon(error)
    this.locked(() => {
      for (const { page } of copies) {
        const r = this.at.pageTable + page * P.WORDS
        if ((w[r + P.STATE]! & PageState.DROPPED) !== 0) {
          this.freePage(page, r)
          continue
        }
        w[r + P.STATE] = PageState.DIRTY
        w[r + P.NEXT] = w[Head.DIRTY_PAGES]!
        w[Head.DIRTY_PAGES] = page
        w[Head.DIRTY_PAGE_COUNT]!++
      }
    })
    Atomics.store(w, Head.SYNC_ERRNO, error.errno)
    this.refuse(error.errno)
  }

  private answer(want: number): number {
    Atomics.store(this.w, Head.SYNC_DONE, want)
    Atomics.notify(this.w, Head.SYNC_DONE)
    this.onAnswered()
    return 0 - this.w[Head.SYNC_ERRNO]!
  }

  private note(): void {
    const w = this.w
    w[Head.LOCK_US] = this.lockMs * 1000
    w[Head.WRITE_US] = this.writeMs * 1000
    w[Head.FLUSH_US] = this.flushMs * 1000
    w[Head.LOG_BYTES] = this.written
    w[Head.PAGES_OUT] = this.evicted
    w[Head.PAGES_IN] = this.loaded
  }

  // ---- Under the lock ----

  /** Every stretch in which programs cannot change anything because of the disk goes through here. */
  readonly locked = <T>(work: () => T): T => {
    this.lock.take()
    const started = performance.now()
    const result = work()
    const held = performance.now() - started
    this.lock.drop()
    this.lockMs += held
    if (held > this.lockMostMs) {
      this.lockMostMs = held
      this.w[Head.LOCK_MAX_US] = held * 1000
    }
    return result
  }

  private readonly removed = new Words()
  private readonly made = new Words()
  private readonly named = new Words()
  /** Take everything that changed off the lists. Its pages stay as they are until they are copied. */
  private freeze(): Copy[] {
    const w = this.w
    const copies = this.locked(() => {
      const dirty = w[Head.DIRTY_INODES] !== END || w[Head.DIRTY_DENTRIES] !== END || w[Head.DIRTY_PAGES] !== END
      if (!dirty) return []
      Atomics.store(w, Head.COMMITTING, 1)
      this.takeDentries()
      this.takeInodes()
      return this.takePages()
    })
    // What went away comes first: its number may be in use again.
    for (const words of [this.removed, this.made, this.named]) if (words.used > 0) this.batches.push(words.taken())
    return copies
  }

  private takeInodes(): void {
    const w = this.w
    let ino = w[Head.DIRTY_INODES]!
    while (ino !== END) {
      const r = this.at.inode + ino * I.WORDS
      const next = w[r + I.DIRTY]!
      w[r + I.DIRTY] = 0
      const inUse = w[r + I.MODE] !== 0
      const named = inUse && w[r + I.NLINK] !== 0
      if (named) putInode(this.made, w, this.at, ino, w[r + I.CUT]!)
      else if (w[r + I.SAVED] === 1) this.removed.push(Record.DROP, ino)
      w[r + I.SAVED] = named ? 1 : 0
      // A file that is open without a name keeps its blocks until it is closed.
      const cut = inUse ? w[r + I.CUT]! : 0
      if (cut !== NO_CUT) this.cuts.push(ino, cut)
      w[r + I.CUT] = NO_CUT
      if (!inUse) {
        w[r + I.DIRTY] = w[Head.INODE_FREE]!
        w[Head.INODE_FREE] = ino
      }
      ino = next
    }
    w[Head.DIRTY_INODES] = END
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
        putEntry(this.named, w, this.at, d)
        w[r + D.LENGTH] = flags | DentryFlag.SAVED
      } else {
        if ((flags & DentryFlag.SAVED) !== 0) this.removed.push(Record.UNENTRY, w[r + D.PARENT]!, w[r + D.COOKIE]!)
        this.freeDentry(d, r)
      }
      d = next
    }
    w[Head.DIRTY_DENTRIES] = END
  }

  private freeDentry(d: number, r: number): void {
    const w = this.w
    const long = (w[r + D.LENGTH]! & NAME_LENGTH) > INLINE_NAME_WORDS * 4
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
      const inode = this.at.inode + ino * I.WORDS
      const isLink = w[inode + I.MODE]! >>> 16 === FileType.LINK
      if ((w[r + P.STATE]! & PageState.DROPPED) !== 0) this.freePage(page, r)
      else if (isLink) {
        w[r + P.STATE] = 0
        putText(this.named, w, this.at.page + page * PAGE_WORDS, ino, new Float64Array(w.buffer, w.byteOffset + (inode + I.SIZE) * 4, 1)[0]!)
      } else {
        w[r + P.STATE] = PageState.FROZEN
        copies.push({ page, ino, index: w[r + P.INDEX]!, named: w[inode + I.NLINK] !== 0 })
      }
      page = next
    }
    w[Head.DIRTY_PAGES] = END
    w[Head.DIRTY_PAGE_COUNT] = 0
    w[Head.PAGE_AGAIN] = 0
    // The list is newest first. Turned round, what was written in a row gets blocks in a row.
    return copies.reverse()
  }

  private freePage(page: number, r: number): void {
    const w = this.w
    w[r + P.STATE] = 0
    w[r + P.PLACE] = 0
    w[r + P.NEXT] = w[Head.PAGE_FREE]!
    w[Head.PAGE_FREE] = page
    w[Head.PAGES_LEFT]!++
  }

  /** The copies are written: programs may change these pages in place again, and they may leave memory. */
  private thaw(copies: readonly Copy[], blocks: Int32Array): void {
    const w = this.w
    this.locked(() => {
      for (const [i, { page }] of copies.entries()) {
        const r = this.at.pageTable + page * P.WORDS
        if ((w[r + P.STATE]! & PageState.DROPPED) !== 0) {
          this.freePage(page, r)
          continue
        }
        w[r + P.STATE] = 0
        w[r + P.PLACE] = blocks[i]!
      }
    })
  }

  // ---- Pages that are only on disk ----

  private hand = 1
  /** With less than a quarter of the pages free, let saved ones go until half are. One in use gets a second chance. */
  makeRoom(): void {
    const w = this.w
    if (Atomics.load(w, Head.PAGES_LEFT) >= this.at.pages >> 2) return
    this.locked(() => {
      for (let seen = 0; seen < 2 * this.at.pages && w[Head.PAGES_LEFT]! < this.at.pages >> 1; seen++) {
        this.hand = this.hand + 1 >= w[Head.PAGE_HIGH]! ? 1 : this.hand + 1
        this.evict(this.hand)
      }
    })
  }

  private evict(page: number): void {
    const w = this.w
    const r = this.at.pageTable + page * P.WORDS
    const place = w[r + P.PLACE]!
    if (place === 0 || w[r + P.STATE] !== 0) return
    if (w[r + P.USED]! > 0) {
      w[r + P.USED] = 0
      return
    }
    const inode = this.at.inode + w[r + P.INODE]! * I.WORDS
    const slot = slotOf(w, this.at, inode, w[r + P.INDEX]!)
    if (slot === 0 || w[slot] !== page) throw new Error(`page ${page} is not where its file has it`)
    this.repoint(inode, slot, -place)
    this.freePage(page, r)
    this.evicted++
  }
  evicted = 0
  loaded = 0

  /** Change one page of a file's map so that a reader at work reads again. */
  private repoint(inode: number, slot: number, to: number): void {
    const w = this.w
    Atomics.store(w, inode + I.SEQ, w[inode + I.SEQ]! + 1)
    Atomics.store(w, slot, to)
    Atomics.store(w, inode + I.SEQ, w[inode + I.SEQ]! + 1)
  }

  private readonly incoming = new Uint8Array(LOAD_AHEAD * PAGE)
  private readonly incomingWords = new Int32Array(this.incoming.buffer)
  /** Bring a page in, with those after it that lie behind it on disk. 0, or -errno. */
  load(ino: number, first: number, count: number): number {
    const most = Math.min(Math.max(count, 1), LOAD_AHEAD, Math.max(1, this.at.pages >> 3))
    const { block, found } = this.locked(() => this.placedAt(ino, first, most))
    if (found === 0) return 0
    if (!this.readBlocks(ino, first, block, found)) return -Errno.IO
    this.makeRoom()
    return this.locked(() => {
      let errno = 0
      for (let i = 0; i < found && errno === 0; i++) errno = this.arrive(ino, first + i, block + i, i)
      return errno
    })
  }

  private placedAt(ino: number, first: number, most: number): { block: number; found: number } {
    const inode = this.at.inode + ino * I.WORDS
    const place = (i: number): number => {
      const slot = slotOf(this.w, this.at, inode, first + i)
      return slot === 0 ? 0 : -this.w[slot]!
    }
    const block = place(0)
    let found = 0
    while (block > 0 && found < most && place(found) === block + found) found++
    return { block, found }
  }

  /** False when the disk does not have what was written there. */
  private readBlocks(ino: number, first: number, block: number, count: number): boolean {
    try {
      this.space.file.read(this.incoming.subarray(0, count * PAGE), { at: block * PAGE })
    } catch {
      return false
    }
    for (let i = 0; i < count; i++) {
      if (checksum(this.incomingWords, i * PAGE_WORDS, (i + 1) * PAGE_WORDS, block + i) !== this.places.sum(ino, first + i)) return false
    }
    return true
  }

  private arrive(ino: number, index: number, block: number, i: number): number {
    const w = this.w
    const inode = this.at.inode + ino * I.WORDS
    const slot = slotOf(w, this.at, inode, index)
    // Cut, replaced or loaded meanwhile: nothing to do, the caller looks again.
    if (slot === 0 || w[slot] !== -block) return 0
    let page = w[Head.PAGE_FREE]!
    if (page !== 0) w[Head.PAGE_FREE] = w[this.at.pageTable + page * P.WORDS + P.NEXT]!
    else if (w[Head.PAGE_HIGH]! < this.at.pages) page = w[Head.PAGE_HIGH]!++
    else return i === 0 ? -Errno.NOSPC : 0
    w[Head.PAGES_LEFT]!--
    const r = this.at.pageTable + page * P.WORDS
    w[r + P.STATE] = 0
    w[r + P.INODE] = ino
    w[r + P.INDEX] = index
    w[r + P.PLACE] = block
    // The read that asked for it does not count as another use.
    w[r + P.USED] = -1
    this.bytes.set(this.incoming.subarray(i * PAGE, (i + 1) * PAGE), (this.at.page + page * PAGE_WORDS) * 4)
    this.repoint(inode, slot, page)
    this.loaded++
    return 0
  }

  /** A page that is not saved yet cannot leave memory. When all are like that, save them first: a read must not fail for lack of room. */
  private loadWithRoom(ino: number, first: number, count: number): number {
    const errno = this.load(ino, first, count)
    if (errno !== -Errno.NOSPC) return errno
    this.commit()
    return this.load(ino, first, count)
  }

  /** Answer the programs that wait for pages. In the middle of a commit, those for whom there is no room have to wait. */
  serveLoads(mayCommit = true): boolean {
    const w = this.w
    let served = false
    for (let at = Head.LOADS; at < Head.MOUNTS; at += LoadField.WORDS) {
      if (Atomics.load(w, at + LoadField.STATE) !== LoadState.ASKED) continue
      const [ino, first, count] = [w[at + LoadField.INODE]!, w[at + LoadField.FIRST]!, w[at + LoadField.COUNT]!]
      const errno = mayCommit ? this.loadWithRoom(ino, first, count) : this.load(ino, first, count)
      if (errno === -Errno.NOSPC && !mayCommit) continue
      w[at + LoadField.ERRNO] = errno
      Atomics.store(w, at + LoadField.STATE, LoadState.DONE)
      Atomics.notify(w, at + LoadField.STATE)
      served = true
    }
    if (served) this.onAnswered()
    return served
  }

  // ---- A new log ----

  /** One short piece of work on a new log, if one is due. False when there is nothing to do. */
  step(): boolean {
    if (this.w[Head.SYNC_ERRNO] !== 0) return false
    const started = performance.now()
    try {
      if (!this.next && !this.begin()) return false
      if (this.next!.step()) this.takeOver(this.next!)
    } catch (error) {
      this.abandon(error)
    }
    this.w[Head.CHECKPOINT_US]! += Math.round((performance.now() - started) * 1000)
    return true
  }

  private begin(): boolean {
    const { length } = this.log
    if (length - this.base <= Math.max(this.checkpointAt, this.base) || length < this.notBefore) return false
    this.next = new Checkpoint(this.w, this.at, this.places, SegmentLog.create(this.space), this.locked)
    return true
  }

  /**
   * The new log has a copy of everything, but not all copied at the same moment. The next commit makes it whole, since
   * it takes all that changed after it was copied. From then on both logs say the same, and the new one can go on.
   */
  private takeOver(next: Checkpoint): void {
    // The copy is flushed first, so that a program that waits for this commit waits for its own changes only.
    if (!this.flush()) return
    this.commit()
    // That commit may have given the new log up.
    if (this.next !== next || this.w[Head.SYNC_ERRNO] !== 0) return
    writeRoot(this.space.file, { generation: ++this.generation, start: next.log.start, mark: next.log.mark, base: next.log.length })
    this.retired = this.log.segments
    this.log = next.log
    this.base = next.log.length
    this.notBefore = 0
    this.next = undefined
    this.checkpoints++
    this.w[Head.CHECKPOINTS] = this.checkpoints
    this.w[Head.CHECKPOINT_BYTES]! += this.base
  }

  /** Segments of the log, of the one before it while the disk may still need that, and of the next. */
  logSegments(): Set<number> {
    return new Set(this.log.segments.concat(this.retired, this.next?.log.segments ?? []))
  }

  /** The disk is full: go on with the log there is, and try again when it is a quarter longer. */
  private abandon(error: unknown): void {
    if (!(error instanceof NotWritten)) throw error
    for (const segment of this.next?.log.segments ?? []) this.space.freeSegment(segment)
    this.next = undefined
    this.notBefore = this.log.length * 1.25
  }
}

/** The word that names page `index` of a file, or 0 when a map page on the way is missing. */
export function slotOf(w: Int32Array, at: Layout, r: number, index: number): number {
  const map = (pointer: number, within: number): number => {
    const page = pointer === 0 ? 0 : w[pointer]!
    return page === 0 ? 0 : at.page + page * PAGE_WORDS + within
  }
  const rest = index - DIRECT_PAGES
  if (rest < 0) return r + I.DIRECT + index
  if (rest < PAGE_WORDS) return map(r + I.INDIRECT, rest)
  return map(map(r + I.DOUBLE, Math.floor((rest - PAGE_WORDS) / PAGE_WORDS)), (rest - PAGE_WORDS) % PAGE_WORDS)
}
