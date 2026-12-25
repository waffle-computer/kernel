import {
  StoreErrno as Errno,
  Changes,
  type Copy,
  checksum,
  failForGood,
  isDirty,
  Head,
  type Layout,
  LOAD_NAMES,
  LOAD_ROOM,
  LoadField,
  LoadState,
  LossState,
  PAGE,
  PAGE_WORDS,
  ROOM_TRIES,
  SharedLock,
  MemoryPages,
  MemoryPlaces,
  NameCache,
  PageCache,
  PlacedRun,
  Words,
  type PageLoader,
} from "../../kernel/core.ts"
import { Checkpoint } from "./checkpoint.ts"
import { Damaged } from "./damage.ts"
import { HandleLost } from "./disk-file.ts"
import { Flag, NO_ERROR } from "./head-values.ts"
import type { Held } from "./held.ts"
import type { BlockChanges, Index } from "./index.ts"
import { type Kept, type Loss, writeLoss } from "./loss.ts"
import { Retries } from "./retries.ts"
import { APART, R, type Root } from "./root.ts"
import type { LogPlace, SegmentLog } from "./segment-log.ts"
import { NotWritten, SEGMENT, SEGMENT_BLOCKS, type Space } from "./space.ts"
import { Sweep } from "./sweep.ts"

/** Bring the tree on disk up to date once the log has grown by this much. A mount reads at most about this much of it. */
const CHECKPOINT_BYTES = 4 << 20
/** Nodes of the tree that stay in memory: 4 MiB. */
const NODES_KEPT = 1024
/** So much may wait for one commit: 16 MiB of contents, and records that fit into one segment of the log. */
const GATHERED_BLOCKS = 4096
const GATHERED_WORDS = SEGMENT / 8
/** Blocks that may wait to be free again: what the last few of the largest commits can have written over. After more, flush at once. */
const HELD_MOST = APART * GATHERED_BLOCKS
/** Names that go away in one step while nobody waits, and in one when programs wait for room. */
const SWEEP_NAMES = 256
const SWEEP_FOR_ROOM = 8192
/** Words of the records that a name and its file go away with. */
const NAME_RECORDS = 5
/** Wait this long before the file is asked to grow again, or the next tree begins, after that did not work. */
const PAUSE_MS = 1000
/** A commit of files in memory looks for questions after so many pages, and not after each short run. */
const SERVE_PAGES = 64
/** Of files in memory, one question brings up to so many pages. */
const LOAD_MOST = 64

/** What a mount found, or made. */
export interface Volume {
  readonly space: Space
  readonly index: Index
  readonly log: SegmentLog
  readonly root: Root
  /** Blocks of the map that the root record names. */
  readonly mapBlocks: readonly number[]
  /** Records that go with the first commit: what the mount has changed. */
  readonly leftovers: Int32Array
  /** Files and folders that no name leads to, with all that is in them. They go in steps, see `Sweep`. */
  readonly nameless: readonly number[]
  readonly isNew: boolean
  /**
   * What the mount goes by, or has to wipe, can be from the last few flushes before it. If a power cut takes that back
   * and leaves what is written from now on, the two do not fit together.
   */
  readonly isYoung: boolean
  /** What is missing, and what is kept of the commits after that. */
  readonly loss: Loss | undefined
  readonly kept: Kept
  /** What the last commits gave up. */
  readonly held: Held
  /** This mount has found the gap, so the log cannot go on where it ends. The highest group that the file tells of. */
  readonly hasGap: boolean
  readonly highest: number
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
 * Some systems do not keep the order of flushes in a power cut. When a commit in the middle is missing, the mount goes
 * back to the one before it, and this goes on in a new place of the log.
 *
 * Names and metadata also are in a tree. It is changed in memory with every commit, and written now and then.
 */
export class SharedDisk {
  private readonly w: Int32Array
  private readonly bytes: Uint8Array
  readonly lock: SharedLock
  private readonly cache: PageCache
  /** The pages of volumes in memory that are not in the cache. */
  readonly memory: MemoryPages
  readonly names: NameCache
  private readonly changes: Changes
  private readonly sweep: Sweep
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

  constructor(
    memory: SharedArrayBuffer,
    readonly at: Layout,
    owner: number,
    readonly volume: Volume,
    places = 0,
  ) {
    const base = at.base * Int32Array.BYTES_PER_ELEMENT
    this.w = new Int32Array(memory, base)
    this.bytes = new Uint8Array(memory, base)
    this.lock = new SharedLock(this.w, owner)
    this.space = volume.space
    this.index = volume.index
    this.log = volume.log
    this.root = volume.root
    this.mapBlocks = volume.mapBlocks
    this.isOurs = volume.isNew
    this.retries = new Retries(this.w)
    Atomics.store(this.w, Head.MARKED, Flag.DOWN)
    this.loss = volume.loss
    this.mustStartOver = volume.hasGap
    if (volume.hasGap) this.savedGroup = volume.highest
    this.leftovers = volume.leftovers
    this.names = new NameCache(
      this.w,
      at,
      this.locked,
      this.index,
      () => this.applied === this.unlogged.length,
    )
    this.sweep = new Sweep(this.index, Array.from(volume.nameless), this.names)
    this.changes = new Changes(this.w, at, this.locked, this.names)
    this.memory = new MemoryPages(this.w, at, this.locked, new MemoryPlaces(places))
    this.cache = new PageCache(this.w, at, this.locked, this.space.file, this.index, this.memory)
    this.refuse(this.makeSure())
    if (this.isTight) this.growAhead()
    this.tellClean()
    this.tellLoss()
    this.tellRoom()
  }

  // ---- What the disk has lost ----

  /** Commits that were saved are missing, and nobody has said yet that they know. */
  loss: Loss | undefined
  private mustStartOver: boolean
  private tellLoss(): void {
    this.w.set(this.loss?.since ?? [0, 0], Head.LOSS_SINCE)
    Atomics.store(this.w, Head.LOSS, this.loss ? LossState.FOUND : LossState.NONE)
  }

  /**
   * A person knows what is missing and does not want the commits after the gap. Their room is free from now on. The next
   * commit takes the note out of the root record. Without one, the next mount asks again.
   */
  forgetLoss(): void {
    if (this.root.isOnItsWay) return
    if (this.loss) {
      this.loss = undefined
      this.volume.kept.drop(this.log.segments)
      this.root.change((words) => writeLoss(words, undefined))
    }
    this.tellLoss()
  }

  /**
   * After a gap a new commit cannot follow the last one that is left. The commits behind the gap are still there, and the
   * next mount would find the gap again. So the log goes on in a segment of its own, and a new tree leads there.
   * Until the root record names that tree, a mount finds everything as this one did.
   */
  private startOver(): boolean {
    if (!this.mustStartOver || !(isDirty(this.w) || this.leftovers.length > 0)) return true
    if (!this.replaceNewest()) return false
    this.freeHeld()
    if (this.w[Head.FAILED] !== 0) return false
    this.log.startOver(this.volume.highest)
    const tree = this.beginTree()
    try {
      while (!tree.mapPlace) tree.step()
    } catch (error) {
      this.dropTree()
      throw error
    }
    if (!this.flush()) return false
    this.mustStartOver = false
    return true
  }

  /**
   * The newest record can lead to commits that this mount leaves out, because their tree is missing. The next tree can be
   * the same one, in the same blocks, and then that record would count again. So ours goes over it, and nothing else is
   * written until the older one cannot come back.
   */
  private replaceNewest(): boolean {
    this.claim()
    while (!this.root.isNewestSafe) {
      this.root.repeat()
      if (!this.flush()) return false
    }
    return true
  }

  // ---- A commit ----

  /** Called after waiting programs got their pages or names, also in the middle of a commit, and after syncs got their answer. */
  onAnswered: () => void = () => {}
  readonly retries: Retries
  private leftovers: Int32Array
  /** Records that are not in the log yet, oldest first. The first `applied` of them are in the tree. */
  private unlogged: Int32Array[] = []
  private applied = 0
  /** Blocks that nothing has in use any more once the next flush has returned, but that older commits name. */
  private freed: number[] = []
  /** The disk did not take a commit, or has no room for more. It is asked again at `retryAt`. */
  get isRefusing(): boolean {
    return this.w[Head.FULL] !== 0 && this.w[Head.FAILED] === 0
  }

  /** How many flushes have returned. */
  flushes = 0

  /** Save, and answer every sync that asked before the start. */
  commit(): number {
    const want = Atomics.load(this.w, Head.SYNC_WANT)
    this.save(true)
    return this.answer(want)
  }

  /**
   * Write everything that changed and flush once. `answer` can say afterwards how it went. `isSync`: somebody waits for it.
   * `mustFit`: nobody can wait until the file has grown, so it does not grow for what programs could write later.
   */
  save(isSync = false, mustFit = false): void {
    if (this.w[Head.FAILED] !== 0) return
    this.retries.begin()
    this.space.beginSave(mustFit)
    this.guarded(() => this.saveAll(isSync))
    // The disk refused a write, although blocks that it has room for already only wait for some more flushes.
    if (this.canHaveRoom && this.hasToSave(isSync))
      this.guarded(() => {
        this.freeHeld()
        this.saveAll(isSync)
      })
    while (this.canSweepForRoom)
      this.guarded(() => {
        this.sweepNames(SWEEP_FOR_ROOM)
        this.saveAll(isSync)
      })
    this.retries.end(this.isRefusing)
    this.settle()
  }
  private settle(): void {
    // Once nothing is on its way, a program believes that there is no more room than this.
    this.tellRoom()
    this.tellClean()
    this.cache.makeRoom()
    this.names.tidy()
    this.note()
  }

  /**
   * Make room in memory: write what has changed, so that it can leave. That needs no flush, and nobody can be served during
   * one. Until the next `save` a crash still shows the volume as the last commit left it, because the log does not name
   * any of this yet.
   */
  putDown(): void {
    if (this.w[Head.FAILED] !== 0) return
    if (this.mustFlush()) return this.save()
    // Whoever only reads may need room too, and writes nothing for that, not even its mark.
    if (isDirty(this.w)) this.guarded(() => this.saveChanges(this.takeChanges(), false))
    // A flush gives blocks back, and the answer to whoever finds the disk full has to be true.
    if (this.isRefusing) return this.save()
    this.settle()
  }
  /** Something is written that no commit names yet. */
  get isGathering(): boolean {
    return this.unlogged.length > 0
  }
  /** What a flush would have to do first, or too much would hang on the next one. The mount reads all contents of the last group. */
  private mustFlush(): boolean {
    if (!this.isProven || this.mustStartOver || this.isRefusing || this.space.isShortOfSegments)
      return true
    return this.gatheredBlocks > GATHERED_BLOCKS || this.hasManyRecords
  }
  private get hasManyRecords(): boolean {
    return this.unlogged.reduce((sum, { length }) => sum + length, 0) > GATHERED_WORDS
  }
  private gatheredBlocks = 0

  /** With nothing changed, a sync answers by itself, unless it is told here that something is still on its way. */
  private tellClean(): void {
    const isClean = this.isProven && this.unlogged.length === 0
    Atomics.store(this.w, Head.COMMITTING, isClean ? Flag.DOWN : Flag.UP)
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

  /** Somebody waits, or something has changed. Whoever only reads needs no room, and flushes for none. */
  private hasToSave(isSync: boolean): boolean {
    return isSync || isDirty(this.w) || this.unlogged.length > 0
  }
  /** A program has asked for a sync since this volume was opened. */
  private wasAsked = false
  private saveAll(isSync: boolean): void {
    // Also when it is the next save that succeeds, because a program may read only then how its sync went.
    this.wasAsked ||= isSync
    if (!this.prove() || !this.startOver()) return
    const needsRoom = this.hasToSave(isSync)
    if (needsRoom && this.lacksSegments) this.findRoom()
    if (this.w[Head.FAILED] !== 0 || !this.hurryTree()) return
    // Programs may have changed something since `startOver` looked. Behind a gap that has to wait for the next save.
    const copies = this.mustStartOver ? [] : this.takeChanges()
    if (copies.length > 0 || this.unlogged.length > 0) this.saveChanges(copies, true)
    else if (!this.wasAsked || this.vouch()) Atomics.store(this.w, Head.SYNC_ERRNO, NO_ERROR)
    while (this.held.count > HELD_MOST && this.flushAgain());
    // Nobody needs room before the file is back, and whoever closes it should not wait for more flushes.
    if (!this.space.mayGrow) return this.letNobodyAdd()
    if (!this.isRefusing) return
    // Before anybody is refused, a tree gives back all of the log that is older.
    if (needsRoom && !this.hurryTree()) return
    this.refuse(needsRoom ? this.findRoom() : this.makeSure())
  }

  private get held(): Held {
    return this.volume.held
  }
  private get canHaveRoom(): boolean {
    return this.w[Head.FULL] === Errno.NOSPC && this.isProven && this.isWaitingForRoom
  }
  /** The device is full, and folders that nobody can reach still have something. Not in the last save, which a page waits for. */
  private get canSweepForRoom(): boolean {
    const { w } = this
    const isFull = w[Head.FULL] === Errno.NOSPC && w[Head.FAILED] === 0
    const canWrite = this.isProven && !this.mustStartOver && w[Head.SYNC_ERRNO] === NO_ERROR
    return isFull && canWrite && this.space.mayGrow && this.sweep.isBusy
  }
  /** Some blocks are free only after a few more flushes: those of the last commits, or of the tree before this one. */
  private get isWaitingForRoom(): boolean {
    return this.held.count > 0 || this.outdated !== undefined
  }
  /** As `makeSure`, but nothing is refused as long as something only waits to be free. It flushes no more often than it has to. */
  private findRoom(): number {
    let errno = this.makeSure()
    while (errno !== 0 && this.isWaitingForRoom && this.flushAgain()) errno = this.makeSure()
    return errno
  }
  /** Flush until every block that is held back can be used again. */
  private freeHeld(): void {
    while (this.held.count > 0 && this.flushAgain());
  }
  /**
   * Flush for what waits for more flushes, and not for more commits. The root record goes along, if only as it was: with
   * nothing to write, a system may do nothing at all. False when that got nowhere.
   */
  private flushAgain(): boolean {
    try {
      this.root.write(this.savedGroup)
      if (!this.root.isOnItsWay) this.root.repeat()
    } catch (error) {
      if (error instanceof NotWritten) return false
      throw error
    }
    return this.flush()
  }

  /**
   * Nothing has changed, and a program wants to hear that what it sees is saved. Some of that may be from an owner who
   * thinks that writing it has failed, and who would write over it after coming back. With our mark there, it cannot.
   */
  private vouch(): boolean {
    if (this.w[Head.MARKED] !== 0) return true
    this.claim()
    return this.flush()
  }

  private takeChanges(): readonly Copy[] {
    const { records, copies } = this.changes.take()
    this.unlogged = this.unlogged.concat(records)
    return copies
  }

  /** `isCommit`: put it into the log and flush. */
  private saveChanges(copies: readonly Copy[], isCommit: boolean): void {
    const placed = new Words()
    const blocks = this.writeContents(copies, placed)
    if (placed.used > 0) this.unlogged.push(placed.taken())
    try {
      this.apply()
      if (isCommit) this.append()
      // Before any of these pages can be changed again: programs may fill all pages before the next commit, and what
      // they were told is written must fit on the disk. With less room than that, calls that add something fail from now on.
      this.refuse(this.makeSure())
      this.letNobodyAdd()
    } catch (error) {
      if (error instanceof NotWritten) this.refuse(error.errno)
      throw error
    } finally {
      this.changes.thaw(copies, blocks)
    }
    if (!isCommit) this.gatheredBlocks += copies.length
    if (!isCommit || !this.flush()) return
    this.commits++
    this.sweep.committed()
    Atomics.add(this.w, Head.COMMITS, 1)
    Atomics.store(this.w, Head.SYNC_ERRNO, NO_ERROR)
  }

  private hasLeftovers = true
  /** What the mount has changed comes before everything else. Then the files that nobody has open any more give their room back. */
  private applyLeftovers(): void {
    if (!this.hasLeftovers) return
    const plain = this.sweep.dropPlain(SWEEP_NAMES)
    this.unlogged.unshift(...[this.leftovers, plain].filter(({ length }) => length > 0))
    this.leftovers = this.leftovers.subarray(0, 0)
    this.hasLeftovers = false
  }
  /** Take some names away in folders that nobody can reach. The next commit saves that. */
  private sweepNames(most: number): void {
    this.applyLeftovers()
    this.apply()
    for (let left = most; left > 0 && this.sweep.isBusy;) {
      const records = this.sweep.step(left)
      if (records.length > 0) this.unlogged.push(records)
      this.apply()
      // About what a name takes with the file behind it. One without any counts too.
      left -= Math.max(1, Math.floor(records.length / NAME_RECORDS))
    }
  }
  /** False when there is nothing to do. */
  private sweepSome(): boolean {
    if (!this.sweep.isBusy || this.mustStartOver) return false
    if (this.hasManyRecords) {
      this.save()
      return true
    }
    this.guarded(() => this.sweepNames(SWEEP_NAMES))
    return true
  }

  private readonly freeing: BlockChanges = {
    placed: (_: number, count: number) => this.space.countFiles(count),
    freed: (block: number) => {
      this.space.countFiles(-1)
      this.freed.push(block)
    },
  }
  private apply(): void {
    for (; this.applied < this.unlogged.length; this.applied++)
      this.index.apply(this.unlogged[this.applied]!, this.freeing)
    this.index.tree.trim(NODES_KEPT)
  }

  private append(): void {
    const started = performance.now()
    const { length } = this.log
    this.root.write(this.savedGroup)
    this.log.append(this.unlogged)
    this.unlogged = []
    this.gatheredBlocks = 0
    this.applied = 0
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
  /**
   * The last group that a flush has returned for. After a gap that is one of the missing ones, until the log goes on behind all
   * of them: with a lower number in the root record, the next mount would see no gap and go on in the old log.
   */
  private savedGroup = 0

  /** Blocks that must be free for all that programs could write until the next commit, and for a new tree with its map. */
  private get promised(): number {
    return this.at.pages + this.index.tree.nodes + this.mapBlocks.length + 1
  }
  /** Room for that and for more log. 0, or why not. */
  private makeSure(): number {
    const { space, promised } = this
    // The last save leaves that to the first one after the file is back.
    if (!space.mayGrow && !space.hasRoom(promised)) return this.w[Head.FULL]!
    return space.ensure(promised)
  }

  /** The next save could make the file grow. */
  get isTight(): boolean {
    if (performance.now() < this.growAt) return false
    return !this.space.isEnough(this.promised, this.w[Head.DIRTY_PAGE_COUNT]!)
  }
  /**
   * The next save has room in the file as it is. Not the first one, because `prove` can make the file longer, nor one that
   * writes a new tree first. Nor one when nobody may add anything, also because the disk refuses or has failed: whoever wants
   * to asks with a sync, and would take an answer before the file has grown for a full disk.
   */
  get canSaveNow(): boolean {
    const { w } = this
    if (!this.isProven || this.mustStartOver || w[Head.FULL] !== 0) return false
    return this.space.isEnough(0, w[Head.DIRTY_PAGE_COUNT]!)
  }
  /** Before this the disk is not asked again to let the file grow for later saves. One that needs it asks all the same. */
  private growAt = 0
  /** Let the file grow now, so that the next saves don't have to. */
  growAhead(): void {
    const errno = this.space.growAhead(this.promised, this.w[Head.DIRTY_PAGE_COUNT]!)
    if (errno !== 0) this.growAt = performance.now() + PAUSE_MS
  }

  /** The browser gives this site so many bytes more than it has. */
  learnRoom(bytesLeft: number): void {
    this.space.learnMost(bytesLeft)
    this.tellRoom()
  }
  /**
   * What programs hear about their disk. Blocks that were given up count as free, although they still wait for some flushes.
   * What deletions need, and pages that are changed in memory, stays in reserve, as root's share does on Linux. The limit of
   * a volume in memory is for the pages of files only, so nothing of it is kept back.
   */
  private tellRoom(): void {
    const { w, space } = this
    const unused = space.unused + this.held.count
    const free = Math.min(unused, space.limit - space.files)
    Atomics.store(w, Head.DISK_BLOCKS, Math.min(space.most * SEGMENT_BLOCKS, space.limit))
    Atomics.store(w, Head.DISK_FREE, free)
    const kept = space.reserve * SEGMENT_BLOCKS + this.promised
    Atomics.store(w, Head.DISK_AVAILABLE, Math.max(0, Math.min(free, unused - kept)))
  }

  /** Let calls that add something fail with `errno`, or go on. */
  private refuse(errno: number): void {
    const w = this.w
    // A disk that has failed for good says that, and not that it is full.
    if (w[Head.FAILED] !== 0) return
    // As long as something only waits to be free or to be emptied, whoever wants to write has to ask, and gets it flushed.
    const canAsk = errno === Errno.NOSPC && (this.isWaitingForRoom || this.sweep.isBusy)
    w[Head.FULL_AT] = Atomics.load(w, Head.CHANGES) - (canAsk ? 1 : 0)
    Atomics.store(w, Head.FULL, errno)
  }

  /**
   * The file does not grow in its last save, so there can be less room afterwards than programs could still fill. From then
   * on they have to ask, and wait until the file is back. If they just went on, more could be waiting for the disk than it
   * has room for, and then nothing could be saved any more, not even that a file is gone.
   */
  private letNobodyAdd(): void {
    const { w, space } = this
    if (space.mayGrow || this.isRefusing || w[Head.FAILED] !== 0 || space.hasRoom(this.promised))
      return
    w[Head.FULL_AT] = Atomics.load(w, Head.CHANGES) - 1
    Atomics.store(w, Head.FULL, Errno.NOSPC)
  }

  private readonly staging = new Uint8Array(SEGMENT)
  private readonly stagingWords = new Int32Array(this.staging.buffer)
  /** Copy the pages to free blocks, as few runs as possible, and list where they went. */
  private writeContents(copies: readonly Copy[], placed: Words): Int32Array {
    const started = performance.now()
    const blocks = new Int32Array(copies.length)
    const list = new PlacedRun(placed)
    let done = 0
    let served = 0
    // Each write to a disk takes time, also a short one.
    const pause = this.space.isInMemory ? SERVE_PAGES : 1
    try {
      // Because a program may need a map of its file made from the tree meanwhile. What was cut off must be gone there.
      this.applyLeftovers()
      this.apply()
      this.claim()
      while (done < copies.length) {
        const run = this.space.take(copies.length - done)
        for (let i = 0; i < run.count; i++) blocks[done + i] = run.block + i
        this.writeRun(copies, done, run.count, run.block, list)
        done += run.count
        // Whoever needs a page from disk should not have to wait for all of a large commit.
        if (done - served < pause) continue
        served = done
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

  private writeRun(
    copies: readonly Copy[],
    first: number,
    count: number,
    block: number,
    list: PlacedRun,
  ): void {
    for (let i = 0; i < count; i++) {
      const { page, file, index } = copies[first + i]!
      const from = (this.at.page + page * PAGE_WORDS) * 4
      this.staging.set(this.bytes.subarray(from, from + PAGE), i * PAGE)
      list.add(
        file,
        index,
        block + i,
        checksum(this.stagingWords, i * PAGE_WORDS, (i + 1) * PAGE_WORDS, block + i),
      )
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
    if (this.isOurs) Atomics.store(this.w, Head.MARKED, Flag.UP)
    this.savedGroup = Math.max(this.savedGroup, this.log.group)
    this.root.flushed()
    // With records that are not in the log yet, the last commit itself still names some of these.
    if (this.unlogged.length === 0) this.held.add(this.freed.splice(0))
    const hasRoom = this.held.flushed()
    if (this.next?.mapPlace && this.canNameTree) this.nameTree(this.next)
    if (hasRoom) this.space.shrink(this.promised)
    return true
  }

  private isProven = false
  /**
   * The file is open again. False when somebody else has written to it, when it is not the same volume, or when a root
   * record of ours got there in part. Whoever hears that opens the volume anew.
   *
   * Nobody can say which writes through the old handle a flush through the new one covers. So whatever no flush has
   * covered yet is written again, by `prove`, or dropped, like a tree. And our mark counts for one opening only. Another
   * tab may have opened the file meanwhile and gone away without a change. With the same mark after our next commit, it
   * would come back and take the file for what it knows.
   */
  isStillMine(): boolean {
    this.isProven = false
    this.isOurs = false
    this.dropTree()
    return this.root.isStill()
  }

  /**
   * Whoever had this volume before may have written its last commit without flushing it, or its flush may have failed.
   * Everything from now on builds on that commit, so it is written again and flushed first. A commit that the mount left
   * out is wiped with the same flush. When that one shows that a power cut may have been here, all of it gets as old as
   * anything has to be that later writes rely on. After a gap, `startOver` sees to that.
   */
  private prove(): boolean {
    if (this.isProven) return true
    this.space.coverFile()
    if (this.root.isBlank) this.root.write(0)
    else this.volume.repeat(this.unlogged)
    if (!this.flush()) return false
    while (this.volume.isYoung && !this.mustStartOver && this.flushes <= APART) {
      this.root.repeat()
      if (!this.flush()) return false
    }
    this.isProven = true
    return true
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
    const { cache, space } = this
    if (!space.isInMemory) return cache.load(ino, first, count)
    // Each `load` is one run. In memory those after it cost less than another question for each.
    const most = Math.min(count, LOAD_MOST)
    for (let done = 0; ;) {
      const before = cache.loaded
      const errno = cache.load(ino, first + done, most - done)
      if (errno !== 0) return done === 0 ? errno : 0
      const brought = cache.loaded - before
      done += brought
      if (brought === 0 || done >= most) return 0
    }
  }

  /** The same for a store in this Worker, as the tests have it. */
  readonly loader: PageLoader = {
    load: (ino, first, count) => this.load(ino, first, count),
    names: (directory) => this.withRoom(LOAD_NAMES, () => this.bring(directory, LOAD_NAMES, 0)),
    room: (pages) => this.withRoom(LOAD_ROOM, () => this.bring(0, LOAD_ROOM, pages), pages),
  }
  private bring(ino: number, first: number, count: number): number {
    if (first === LOAD_ROOM) return count > 0 && this.cache.hasRoom(count) ? 0 : -Errno.NOSPC
    const errno = first === LOAD_NAMES ? this.names.bring(ino) : this.load(ino, first, count)
    // Looking around in a large volume leads through most of the tree.
    this.index.tree.trim(NODES_KEPT)
    return errno
  }

  /**
   * What is not written yet cannot leave memory. When all is like that, write it first: a read must not fail for lack of
   * room. Programs go on meanwhile and may take what came free, so once is not always enough.
   */
  private withRoom(first: number, bring: () => number, count = 0): number {
    let errno = bring()
    for (let tries = 0; errno === -Errno.NOSPC && tries < ROOM_TRIES; tries++) {
      const mayHelp = isDirty(this.w)
      this.putDown()
      // Whoever needs rows and no pages looks for itself.
      if (first === LOAD_ROOM && count === 0) return 0
      errno = bring()
      if (!mayHelp || this.isRefusing || this.w[Head.FAILED] !== 0) break
    }
    return errno === -Errno.NOSPC && first === LOAD_NAMES ? -Errno.NOMEM : errno
  }

  /** Answer the programs that wait for pages or names. In the middle of a commit, those for whom there is no room have to wait. */
  serveLoads(mayCommit = true): boolean {
    const { answered } = this
    try {
      for (let at = Head.LOADS; at < this.at.undo; at += LoadField.WORDS) {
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
    const bring = (): number => this.bringFor(at)
    return mayCommit
      ? this.withRoom(this.w[at + LoadField.FIRST]!, bring, this.w[at + LoadField.COUNT]!)
      : bring()
  }
  private bringFor(at: number): number {
    const w = this.w
    const [ino, first, count] = [
      w[at + LoadField.INODE]!,
      w[at + LoadField.FIRST]!,
      w[at + LoadField.COUNT]!,
    ]
    const isAgain = [at, ino, first].every((word, i) => word === this.endedAt[i])
    // Throws when the file has ended before, as by the commit that was to make room. That says nothing about this place.
    this.space.file.getSize()
    try {
      const errno = this.bring(ino, first, count)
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
    this.cache.makeRoom()
    if (this.memory.step()) return true
    if (w[Head.FAILED] !== 0 || w[Head.SYNC_ERRNO] !== 0 || performance.now() < this.pausedUntil)
      return false
    // The tree first, or the log would grow for as long as there is something to take away.
    if (this.isProven) return this.advance() || this.sweepSome()
    this.guarded(() => void this.prove())
    this.tellClean()
    return true
  }
  /** More blocks wait for some flushes than are free. Whoever fills the disk next would have to wait for those. */
  get isShortOfFree(): boolean {
    const { w, held, space } = this
    if (!this.isProven || w[Head.SYNC_ERRNO] !== NO_ERROR || w[Head.FAILED] !== 0) return false
    return held.count > space.unused && performance.now() >= this.pausedUntil
  }
  /** One of those flushes, while nobody waits. */
  freeSome(): void {
    this.guarded(() => {
      if (!this.flushAgain()) this.pausedUntil = performance.now() + PAUSE_MS
    })
    // The blocks of an old tree may be free with it.
    this.tellRoom()
  }
  /** False when there is nothing to do for the tree on disk. */
  private advance(): boolean {
    if (!this.next && !this.begin()) return false
    // It is written, and the commit that is due soon flushes it as well.
    if (this.next!.mapPlace && (this.isGathering || isDirty(this.w))) return false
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
   * in time not even a deleted file could be saved. So it is finished before the next commit, and the old one given up,
   * however long that takes. Also before the first one, with our mark in front of it: a tab may never live long enough
   * for a second commit. The same when the log has become long. False when a flush has failed.
   */
  private hurryTree(): boolean {
    if (!this.lacksSegments && !this.log.isLong) return true
    if (isDirty(this.w)) this.claim()
    if (this.next || this.outdated) this.finishTree()
    // That one gave back only the log before its own place. A new one gives back what has come since.
    if (this.w[Head.FAILED] === 0 && this.begin()) this.finishTree()
    return this.w[Head.FAILED] === 0
  }
  private finishTree(): void {
    while (this.next && this.w[Head.FAILED] === 0) this.stepTree(this.next)
    while (this.outdated && this.flushAgain());
  }

  /** A whole segment that the log no longer needs would help. */
  private get lacksSegments(): boolean {
    return this.isRefusing || this.space.isShortOfSegments
  }

  /** The next one may take blocks that were freed during this one. */
  private giveUpTree(): void {
    this.dropTree()
    this.pausedUntil = performance.now() + PAUSE_MS
  }
  private dropTree(): void {
    this.next?.drop()
    this.next = undefined
    this.base = this.baseBefore
  }

  private begin(): boolean {
    const isDue =
      this.log.length - this.base > this.checkpointAt || (this.lacksSegments && this.log.hasPast)
    // The tree must be as some commit left it, and nothing goes to the file before our mark.
    if (!isDue || !this.isOurs || this.mustStartOver || this.unlogged.length > 0) return false
    // One tree after the other, or the old ones would never be given up when each commit makes the log grow a lot.
    if (this.outdated) return false
    this.beginTree()
    return true
  }
  private beginTree(): Checkpoint {
    const unnamed = (this.outdated?.blocks ?? []).concat(this.volume.kept.own, this.held.blocks)
    this.next = new Checkpoint(this.space, this.index, this.log, this.mapBlocks, unnamed)
    this.baseBefore = this.base
    this.base = this.log.length
    return this.next
  }

  /**
   * Both root records can be younger than the last few flushes, as in a new volume. If the tree and the record that does
   * not lead to it were missing, nothing could be opened. Some more flushes, and one of the two is old enough.
   */
  private get canNameTree(): boolean {
    return this.root.isReady || this.mustStartOver
  }

  /** The new tree is on disk. From now on the root record leads to it, and a mount reads the log from where it began. */
  private nameTree(tree: Checkpoint): void {
    const { place, root, nodes, mapPlace, mapBlocks, dead, written, nextFile, latest } = tree
    tree.landed()
    this.next = undefined
    this.baseBefore = this.base
    this.mapBlocks = mapBlocks
    this.outdated = { blocks: (this.outdated?.blocks ?? []).concat(dead), place }
    this.root.change(
      (words) => {
        words.set(
          [place.segment * SEGMENT_BLOCKS + place.at / PAGE, place.group, place.sum],
          R.LOG_BLOCK,
        )
        words.set(
          [
            root.block,
            root.sum,
            root.level,
            nodes,
            mapPlace!.block,
            mapPlace!.sum,
            mapBlocks.length,
          ],
          R.TREE,
        )
        words[R.NEXT_FILE] = nextFile
        words.set(latest, R.LATEST)
        writeLoss(words, this.loss)
      },
      () => this.forgetOutdated(),
    )
    this.checkpoints++
    this.w[Head.CHECKPOINTS] = this.checkpoints
    this.w[Head.CHECKPOINT_BYTES]! += (written.length + mapBlocks.length) * PAGE
  }

  /** Both places have the newest record. That can be the end of two changes at once. */
  private forgetOutdated(): void {
    if (!this.outdated) return
    const { blocks, place } = this.outdated
    for (const block of blocks) this.space.release(block)
    this.log.dropBefore(place, this.volume.kept.segments)
    this.outdated = undefined
  }

  /** For the checks: the segments of this log, and of the one behind a gap. */
  ownSegments(): ReadonlySet<number> {
    return new Set(this.log.segments.concat(Array.from(this.volume.kept.segments)))
  }
  /** For the checks: every block in use that holds no contents. */
  ownBlocks(): number[] {
    const { tree } = this.index
    const nodes: number[] = []
    tree.each(({ block }) => void (block !== 0 && nodes.push(block)))
    return nodes.concat(
      tree.dead,
      this.freed,
      this.held.blocks,
      this.mapBlocks,
      this.volume.kept.own,
      this.outdated?.blocks ?? [],
      this.next?.dead.slice(0, this.next.dead.length - this.mapBlocks.length) ?? [],
      this.next?.mapBlocks ?? [],
    )
  }
}
