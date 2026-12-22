import { Errno } from "../store.ts"
import { Changes, type Copy } from "./changes.ts"
import { Checkpoint } from "./checkpoint.ts"
import { checksum } from "./checksum.ts"
import { Damaged } from "./damage.ts"
import { HandleLost } from "./disk-file.ts"
import { failForGood, isDirty } from "./disk-state.ts"
import type { Index } from "./index.ts"
import { Head, type Layout, LOAD_NAMES, LoadField, LoadState, PAGE, PAGE_WORDS } from "./layout.ts"
import { SharedLock } from "./lock.ts"
import { NameCache } from "./names.ts"
import { PageCache } from "./page-cache.ts"
import { everyPlaced, PlacedRun, Words } from "./records.ts"
import { R, type Root } from "./root.ts"
import type { LogPlace, SegmentLog } from "./segment-log.ts"
import type { PageLoader } from "./shared-store.ts"
import { NotWritten, SEGMENT, SEGMENT_BLOCKS, type Space } from "./space.ts"

/** Bring the tree on disk up to date once the log has grown by this much. A mount reads at most about this much of it. */
const CHECKPOINT_BYTES = 4 << 20
/** On a full disk the log must not take what is left. */
const CHECKPOINT_BYTES_WHEN_FULL = SEGMENT / 2
/** Nodes of the tree that stay in memory: 4 MiB. */
const NODES_KEPT = 1024
/** Wait this long before a disk that had no room is asked again, then twice as long, up to the most. */
const RETRY_MS = 1000
const RETRY_MOST_MS = 30_000

const NONE: ReadonlySet<number> = new Set()
function blocksPlacedIn(groups: readonly Int32Array[]): ReadonlySet<number> {
  if (groups.length === 0) return NONE
  const blocks = new Set<number>()
  for (const words of groups) everyPlaced(words, (block, count) => {
    for (let i = 0; i < count; i++) blocks.add(block + i)
    return true
  })
  return blocks
}

/** What a mount found, or made. */
export interface Volume {
  readonly space: Space
  readonly index: Index
  readonly log: SegmentLog
  readonly root: Root
  /** Blocks of the map that the root record names. */
  readonly mapBlocks: readonly number[]
  /** Records that go with the first commit: what a crash left behind. */
  readonly leftovers: Int32Array
  readonly isNew: boolean
  /**
   * Write the root record and the last commit again, as they are in the file, and wipe the place of the next one. Then
   * write the contents again that these records name, which are not in the log yet.
   */
  repeat(unlogged: readonly Int32Array[]): void
}

/**
 * The one owner of the disk. A commit takes every change since the last one as final states, so a file that came and
 * went between two commits costs nothing. Contents go to free blocks and stay there; the log only gets names, metadata
 * and the places of contents with their checksums. Both are in one file, so one flush saves both, in any order: a
 * mount that finds the last group without its contents leaves that group out.
 *
 * Names and metadata also are in a tree. It is changed in memory with every commit, and written now and then.
 */
export class SharedDisk {
  private readonly w: Int32Array
  private readonly bytes: Uint8Array
  private readonly lock: SharedLock
  private readonly cache: PageCache
  readonly names: NameCache
  private readonly changes: Changes
  readonly space: Space
  readonly index: Index
  readonly log: SegmentLog
  private readonly root: Root
  /** For the report: time the lock was held, and time spent in the disk's own calls. */
  lockMs = 0
  private lockMostMs = 0
  private writeMs = 0
  private flushMs = 0
  private written = 0
  commits = 0
  checkpoints = 0
  checkpointAt = CHECKPOINT_BYTES

  constructor(memory: SharedArrayBuffer, readonly at: Layout, owner: number, private readonly volume: Volume) {
    this.w = new Int32Array(memory, at.base * 4)
    this.bytes = new Uint8Array(memory, at.base * 4)
    this.lock = new SharedLock(this.w, owner)
    this.space = volume.space
    this.index = volume.index
    this.log = volume.log
    this.root = volume.root
    this.mapBlocks = volume.mapBlocks
    this.isOurs = volume.isNew
    this.leftovers = volume.leftovers
    this.names = new NameCache(this.w, at, this.locked, this.index, () => this.applied === this.unlogged.length)
    this.changes = new Changes(this.w, at, this.locked, this.names)
    this.cache = new PageCache(this.w, at, this.locked, this.space.file, this.index)
    this.refuse(this.makeSure())
    this.tellClean()
  }

  // ---- A commit ----

  /** Called after waiting programs got their pages or names, also in the middle of a commit, and after syncs got their answer. */
  onAnswered: () => void = () => {}
  retryAt = 0
  private retryMs = RETRY_MS
  private leftovers: Int32Array
  /** Records that are not in the log yet, oldest first. The first `applied` of them are in the tree. */
  private unlogged: Int32Array[] = []
  private applied = 0
  /** Blocks that nothing names any more once the next flush has returned. */
  private freed: number[] = []
  /**
   * When the log did not take a commit, it goes into the next group together with later changes. Blocks that it wrote and
   * that those changes gave up are still in that group. As long as that is the last one in the log, a mount reads them
   * to see whether it is whole. So they are free only when the group after it is saved.
   */
  private tried: ReadonlySet<number> = NONE
  private passing: number[] = []
  private held: { group: number; blocks: number[] }[] = []
  /** The disk did not take a commit, or has no room for more. It is asked again at `retryAt`. */
  get isRefusing(): boolean {
    return this.w[Head.FULL] !== 0 && this.w[Head.FAILED] === 0
  }

  /** How many flushes have returned. */
  flushes = 0

  /** Save, and answer every sync that asked before the start. */
  commit(): number {
    const want = Atomics.load(this.w, Head.SYNC_WANT)
    this.save()
    return this.answer(want)
  }

  /** Write everything that changed and flush once. `answer` can say afterwards how it went. */
  save(): void {
    if (this.w[Head.FAILED] !== 0) return
    this.guarded(() => this.saveAll())
    this.planRetry()
    this.tellClean()
    this.cache.makeRoom()
    this.names.tidy()
    this.note()
  }

  /** With nothing changed, a sync answers by itself, unless it is told here that something is still on its way. */
  private tellClean(): void {
    Atomics.store(this.w, Head.COMMITTING, this.isProven && this.unlogged.length === 0 ? 0 : 1)
  }

  /** Run something that writes. Afterwards every sync gets the answer that fits how it went. */
  private guarded(work: () => void): void {
    try {
      work()
    } catch (error) {
      // Nothing is lost by that. The same is done again once the file is open again, and `prove` makes up for a missing flush.
      if (error instanceof HandleLost) {
        this.isProven = false
        return
      }
      if (error instanceof NotWritten) {
        // Nothing that was saved has changed, and all the rest stays in memory for another try. Until one succeeds, every sync says why.
        Atomics.store(this.w, Head.SYNC_ERRNO, error.errno)
        this.refuse(error.errno)
        return
      }
      if (!(error instanceof Damaged)) throw error
      // Names in memory are still right, but where they are on disk is not known. What is there can only be read from now on.
      failForGood(this.w)
      console.error(error)
    }
  }

  private saveAll(): void {
    if (!this.prove() || !this.hurryTree()) return
    this.tried = blocksPlacedIn(this.unlogged)
    const { records, copies } = this.changes.take()
    this.unlogged = this.unlogged.concat(records)
    if (copies.length > 0 || this.unlogged.length > 0) this.saveChanges(copies)
    else Atomics.store(this.w, Head.SYNC_ERRNO, 0)
    if (this.isRefusing) this.refuse(this.makeSure())
  }

  private saveChanges(copies: readonly Copy[]): void {
    const placed = new Words()
    const blocks = this.writeContents(copies, placed)
    if (placed.used > 0) this.unlogged.push(placed.taken())
    try {
      this.apply()
      this.append()
      // Before any of these pages can be changed again: programs may fill all pages before the next commit, and what
      // they were told is written must fit on the disk. With less room than that, calls that add something fail from now on.
      this.refuse(this.makeSure())
    } catch (error) {
      if (error instanceof NotWritten) this.refuse(error.errno)
      throw error
    } finally {
      this.changes.thaw(copies, blocks)
    }
    if (!this.flush()) return
    this.commits++
    Atomics.add(this.w, Head.COMMITS, 1)
    Atomics.store(this.w, Head.SYNC_ERRNO, 0)
  }

  private apply(): void {
    const blocks = { placed: () => {}, freed: (block: number) => void (this.tried.has(block) ? this.passing : this.freed).push(block) }
    for (; this.applied < this.unlogged.length; this.applied++) this.index.apply(this.unlogged[this.applied]!, blocks)
    this.index.tree.trim(NODES_KEPT)
  }

  private append(): void {
    const started = performance.now()
    const { length } = this.log
    this.root.write(this.savedGroup)
    this.log.append(this.unlogged)
    this.unlogged = []
    this.applied = 0
    if (this.passing.length > 0) this.held.push({ group: this.log.group, blocks: this.passing.splice(0) })
    this.written += this.log.length - length
    this.writeMs += performance.now() - started
  }
  /**
   * Until the file has our mark, nothing is written but what `prove` writes. Whoever had this volume before takes an
   * unchanged mark for a file that nobody has changed, also in the blocks that are free.
   */
  private claim(): void {
    if (this.isOurs) return
    this.root.claim(this.savedGroup)
    this.isOurs = true
  }
  /** The root record carries the mark of this opening of the file. */
  private isOurs: boolean
  /** The last group that a flush has returned for. */
  private savedGroup = 0

  /** Room for everything that programs could write until the next commit, and for a new tree and more log. 0, or why not. */
  private makeSure(): number {
    this.space.reserve = 2 + Math.ceil((this.index.tree.nodes + this.mapBlocks.length + 1) / SEGMENT_BLOCKS)
    return this.space.ensure(this.at.pages)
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

  private readonly staging = new Uint8Array(SEGMENT)
  private readonly stagingWords = new Int32Array(this.staging.buffer)
  /** Copy the pages to free blocks, as few runs as possible, and list where they went. */
  private writeContents(copies: readonly Copy[], placed: Words): Int32Array {
    const started = performance.now()
    const blocks = new Int32Array(copies.length)
    const list = new PlacedRun(placed)
    let done = 0
    try {
      // Because a program may need a map of its file made from the tree meanwhile. What was cut off must be gone there.
      if (this.leftovers.length > 0) this.unlogged.unshift(this.leftovers)
      this.leftovers = this.leftovers.subarray(0, 0)
      this.apply()
      this.claim()
      while (done < copies.length) {
        const run = this.space.take(copies.length - done)
        for (let i = 0; i < run.count; i++) blocks[done + i] = run.block + i
        this.writeRun(copies, done, run.count, run.block, list)
        done += run.count
        // Whoever needs a page from disk should not have to wait for all of a large commit.
        this.serveLoads(false)
      }
    } catch (error) {
      for (const block of blocks) if (block !== 0) this.space.release(block)
      this.changes.putBack(copies)
      throw error
    } finally {
      this.writeMs += performance.now() - started
    }
    return blocks
  }

  private writeRun(copies: readonly Copy[], first: number, count: number, block: number, list: PlacedRun): void {
    for (let i = 0; i < count; i++) {
      const { page, file, index } = copies[first + i]!
      const from = (this.at.page + page * PAGE_WORDS) * 4
      this.staging.set(this.bytes.subarray(from, from + PAGE), i * PAGE)
      list.add(file, index, block + i, checksum(this.stagingWords, i * PAGE_WORDS, (i + 1) * PAGE_WORDS, block + i))
    }
    this.space.write(this.staging.subarray(0, count * PAGE), block)
    this.written += count * PAGE
  }

  /** False when it failed. That is final: nobody can say what reached the disk. */
  private flush(): boolean {
    const started = performance.now()
    try {
      this.space.file.flush()
    } catch (error) {
      if (error instanceof HandleLost) throw error
      failForGood(this.w)
      console.error("flush failed", error)
      return false
    } finally {
      const took = performance.now() - started
      this.flushMs += took
      this.w[Head.FLUSH_MAX_US] = Math.max(this.w[Head.FLUSH_MAX_US]!, took * 1000)
    }
    this.flushes++
    this.savedGroup = this.log.group
    this.root.flushed()
    if (this.next?.mapPlace) this.nameTree(this.next)
    while (this.held.length > 0 && this.held[0]!.group < this.savedGroup) for (const block of this.held.shift()!.blocks) this.space.release(block)
    // Only now does nothing on disk name these any more. With records that are not in the log yet, it still does.
    if (this.unlogged.length === 0 && this.freed.length > 0) {
      for (const block of this.freed.splice(0)) this.space.release(block)
      this.space.shrink(this.at.pages)
    }
    return true
  }

  private isProven = false
  /**
   * The file is open again. False when somebody else has written to it, or when it is not the same volume.
   *
   * Nobody can say which writes through the old handle a flush through the new one covers. So whatever no flush has
   * covered yet is written again, by `prove`, or dropped, like a tree. And our mark counts for one opening only. Another
   * tab may have opened the file meanwhile and gone away without a change. With the same mark after our next commit, it
   * would come back and take the file for what it knows.
   */
  isStillMine(root: Int32Array | undefined): boolean {
    this.isProven = false
    this.isOurs = false
    this.dropTree()
    return this.root.isStill(root)
  }

  /**
   * Whoever had this volume before may have written its last commit without flushing it, or its flush may have failed.
   * Everything from now on builds on that commit, so it is written again and flushed first. A commit that the mount left
   * out is wiped with the same flush.
   */
  private prove(): boolean {
    if (this.isProven) return true
    this.space.coverFile()
    if (this.root.isBlank) this.root.write(0)
    else this.volume.repeat(this.unlogged)
    this.isProven = this.flush()
    return this.isProven
  }

  /** Tell every sync up to number `want` how the last save went. */
  answer(want: number): number {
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

  // ---- Pages and names that are only on disk ----

  get evicted(): number {
    return this.cache.evicted
  }
  get loaded(): number {
    return this.cache.loaded
  }
  load(ino: number, first: number, count: number): number {
    return this.cache.load(ino, first, count)
  }

  /** The same for a store in this Worker, as the tests have it. */
  readonly loader: PageLoader = {
    load: (ino, first, count) => this.load(ino, first, count),
    names: (directory) => this.bringWithRoom(directory, LOAD_NAMES, 0),
  }
  private bring(ino: number, first: number, count: number): number {
    const errno = first === LOAD_NAMES ? this.names.bring(ino) : this.load(ino, first, count)
    // Looking around in a large volume leads through most of the tree.
    this.index.tree.trim(NODES_KEPT)
    return errno
  }

  /** What is not saved yet cannot leave memory. When all is like that, save it first: a read must not fail for lack of room. */
  private bringWithRoom(ino: number, first: number, count: number): number {
    const errno = this.bring(ino, first, count)
    if (errno !== -Errno.NOSPC) return errno
    this.save()
    const again = this.bring(ino, first, count)
    return again === -Errno.NOSPC && first === LOAD_NAMES ? -Errno.NOMEM : again
  }

  /** Answer the programs that wait for pages or names. In the middle of a commit, those for whom there is no room have to wait. */
  serveLoads(mayCommit = true): boolean {
    const { answered } = this
    try {
      for (let at = Head.LOADS; at < Head.LOADS_END; at += LoadField.WORDS) {
        if (Atomics.load(this.w, at + LoadField.STATE) !== LoadState.ASKED) continue
        const errno = this.loadFor(at, mayCommit)
        if (errno !== -Errno.NOSPC || mayCommit) this.answerLoad(at, errno)
      }
    } finally {
      if (this.answered > answered) this.onAnswered()
    }
    return this.answered > answered
  }
  private answered = 0
  private answerLoad(at: number, errno: number): void {
    const w = this.w
    this.answered++
    w[at + LoadField.ERRNO] = errno
    Atomics.store(w, at + LoadField.STATE, LoadState.DONE)
    Atomics.notify(w, at + LoadField.STATE)
  }

  /** The request at which the file ended last. */
  private endedAt: readonly number[] = []
  private loadFor(at: number, mayCommit: boolean): number {
    const w = this.w
    const [ino, first, count] = [w[at + LoadField.INODE]!, w[at + LoadField.FIRST]!, w[at + LoadField.COUNT]!]
    const isAgain = [at, ino, first].every((word, i) => word === this.endedAt[i])
    try {
      const errno = mayCommit ? this.bringWithRoom(ino, first, count) : this.bring(ino, first, count)
      // This place can be read. If the file ends here once more, that is another story.
      if (isAgain) this.endedAt = []
      return errno
    } catch (error) {
      if (!(error instanceof HandleLost)) throw error
      // When the same one ends it twice in a row, the disk cannot read this place, and everybody else has to go on.
      this.endedAt = [at, ino, first]
      if (isAgain) this.answerLoad(at, -Errno.IO)
      throw error
    }
  }

  // ---- The tree on disk ----

  private next: Checkpoint | undefined
  /** Length of the log when the last one began, and when the last one before that did. Before `pausedUntil` none begins. */
  private base = 0
  private baseBefore = 0
  private pausedUntil = 0
  private mapBlocks: readonly number[]
  /** Blocks and a place in the log that only an older root record needs. */
  private outdated: { blocks: number[]; place: LogPlace } | undefined

  /** One short piece of work that nobody waits for, if any is due. False when there is nothing to do. */
  step(): boolean {
    const w = this.w
    if (w[Head.FAILED] !== 0 || w[Head.SYNC_ERRNO] !== 0 || performance.now() < this.pausedUntil) return false
    if (this.isProven) return this.advance()
    this.guarded(() => void this.prove())
    this.tellClean()
    return true
  }
  /** False when there is nothing to do for the tree on disk. */
  private advance(): boolean {
    if (!this.next && !this.begin()) return false
    try {
      this.stepTree(this.next!)
    } catch (error) {
      if (!(error instanceof HandleLost)) throw error
      this.isProven = false
    }
    return true
  }
  private stepTree(tree: Checkpoint): void {
    const started = performance.now()
    try {
      // Written, and no commit came that would have flushed it.
      if (tree.mapPlace) this.flush()
      else tree.step()
    } catch (error) {
      if (!(error instanceof NotWritten)) throw error
      this.giveUpTree()
    }
    this.w[Head.CHECKPOINT_US]! += Math.round((performance.now() - started) * 1000)
  }

  /**
   * On a full disk the log goes on in what is kept for the next tree, and only a new tree gives that back. Without one
   * in time not even a deleted file could be saved. So it is finished before the next commit, however long that takes.
   * Also before the first one, with our mark in front of it: a tab may never live long enough for a second commit.
   * False when a flush has failed.
   */
  private hurryTree(): boolean {
    if (this.space.empty >= this.space.reserve) return true
    if (isDirty(this.w)) this.claim()
    if (!this.next && !this.begin()) return true
    while (this.next && this.w[Head.FAILED] === 0) this.stepTree(this.next)
    return this.w[Head.FAILED] === 0
  }

  /** The next one may take blocks that were freed during this one. */
  private giveUpTree(): void {
    this.dropTree()
    this.pausedUntil = performance.now() + RETRY_MS
  }
  private dropTree(): void {
    this.next?.drop()
    this.next = undefined
    this.base = this.baseBefore
  }

  private begin(): boolean {
    const limit = this.isRefusing ? Math.min(this.checkpointAt, CHECKPOINT_BYTES_WHEN_FULL) : this.checkpointAt
    // The tree must be as some commit left it, and nothing goes to the file before our mark.
    if (!this.isOurs || this.unlogged.length > 0 || this.log.length - this.base <= limit) return false
    const unnamed = this.held.flatMap(({ blocks }) => blocks).concat(this.outdated?.blocks ?? [])
    this.next = new Checkpoint(this.space, this.index.tree, this.log, this.mapBlocks, unnamed)
    this.baseBefore = this.base
    this.base = this.log.length
    return true
  }

  /** The new tree is on disk. From now on the root record leads to it, and a mount reads the log from where it began. */
  private nameTree(tree: Checkpoint): void {
    const { place, root, nodes, mapPlace, mapBlocks, dead, written } = tree
    tree.landed()
    this.next = undefined
    this.baseBefore = this.base
    this.mapBlocks = mapBlocks
    this.outdated = { blocks: (this.outdated?.blocks ?? []).concat(dead), place }
    this.root.change((words) => {
      words.set([place.segment * SEGMENT_BLOCKS + place.at / PAGE, place.group, place.sum], R.LOG_BLOCK)
      words.set([root.block, root.sum, root.level, nodes, mapPlace!.block, mapPlace!.sum, mapBlocks.length], R.TREE)
    }, () => this.forgetOutdated())
    this.checkpoints++
    this.w[Head.CHECKPOINTS] = this.checkpoints
    this.w[Head.CHECKPOINT_BYTES]! += (written.length + mapBlocks.length) * PAGE
  }

  /** Both places have the newest record. That can be the end of two changes at once. */
  private forgetOutdated(): void {
    if (!this.outdated) return
    const { blocks, place } = this.outdated
    for (const block of blocks) this.space.release(block)
    this.log.dropBefore(place)
    this.outdated = undefined
  }

  /** For the checks: every block in use that holds no contents. */
  ownBlocks(): number[] {
    const { tree } = this.index
    const nodes: number[] = []
    tree.each(({ block }) => void (block !== 0 && nodes.push(block)))
    return nodes.concat(tree.dead, this.freed, this.passing, this.held.flatMap(({ blocks }) => blocks), this.mapBlocks, this.outdated?.blocks ?? [], this.next?.dead.slice(0, this.next.dead.length - this.mapBlocks.length) ?? [], this.next?.mapBlocks ?? [])
  }
}
