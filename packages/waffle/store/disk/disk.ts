import { Errno } from "../../kernel/tables/files.ts"
import { type Copy, isDirty } from "../../kernel/tables/disk.ts"
import { checksum } from "../log/checksum.ts"
import {
  Head,
  type Layout,
  LossState,
  PAGE,
  PAGE_WORDS,
  fileAt,
} from "../../kernel/tables/store.ts"
import { PlacedRun, Words } from "../log/records.ts"
import { putNs } from "../time.ts"
import { Aside } from "./aside.ts"
import { Answers, failForGood } from "./answers.ts"
import { HandleLost, isMissing } from "./disk-file.ts"
import { DiskLoads, type OwnLoader } from "./disk-loads.ts"
import { APART, isThereFrom } from "./flushes.ts"
import { Failed, Flag, NO_ERROR } from "./head-values.ts"
import type { Held } from "./held.ts"
import type { Helpers, MakeHelpers } from "./helpers.ts"
import { type BlockChanges, type Index, isAbout } from "./index.ts"
import { Clear, type Kept, type Loss, type Recovery, writeLoss } from "./loss.ts"
import { Retries } from "./retries.ts"
import type { Root } from "./root.ts"
import type { SegmentLog } from "./segment-log.ts"
import { NotWritten, SEGMENT, SEGMENT_BLOCKS, type Space } from "./space.ts"
import { Sweep } from "./sweep.ts"
import { Trees } from "./trees.ts"

/** Nodes of the tree that stay in memory: 4 MiB. */
const NODES_KEPT = 1024
/** Blocks for the log of a save that has to make room first, and of the commits that make it. */
export const LOG_FIRST = 8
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
/** Wait this long before the file is asked to grow again, or a flush is made ahead, after that did not work. */
const PAUSE_MS = 1000
/** The same for room that is only there in case the device gets full. */
const ASIDE_AGAIN_MS = 60_000
/** A commit of files in memory looks for questions after so many pages, and not after each short run. */
const SERVE_PAGES = 64
/** Of files in memory, one question brings up to so many pages. */
const LOAD_MOST = 64
/** A request can cross a map boundary and need the map that names both maps. */
const LOAD_MAPS = 3
/** So many mapped pages share the save of ordinary changes when a page is left: 1 MiB. The browser may end a page whose save takes longer. */
const SHARED_MOST = SEGMENT_BLOCKS

/** Ordinary changes that are written, and only their commit is still missing. They don't depend on what comes after them. */
interface Sealed {
  /** So many of the records that wait for the log, from the first one on. */
  readonly count: number
  /** The time of the latest one, as `Index.latest`. */
  readonly latest: Int32Array
}

/** What a mount found, or made. */
export interface Volume extends Recovery {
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
  /** In these somebody looks for names first. Those that lead to others come first. */
  readonly folders: readonly number[]
  readonly isNew: boolean
  /** The time of the latest change that the file has, as `Index.latest`. The mount itself may have changed something since. */
  readonly latest: bigint
  /** There is a doubt, or something else that another look may resolve. */
  readonly isUnsure?: boolean
  readonly kept: Kept
  /** What the last commits gave up. */
  readonly held: Held
  /**
   * Write the root record and the last commit again, as they are in the file. Clear the next place unless it must wait for our mark. Then
   * write the contents again that these records name, which are not in the log yet. False when the device doesn't give all of
   * the contents, so that nobody can say whether the rest was ever saved. `isLastSaved`: a flush has returned for the last commit.
   */
  repeat(unlogged: readonly Int32Array[], isLastSaved: boolean, clear: Clear): boolean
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
  /** The words of the store. */
  readonly w: Int32Array
  private readonly bytes: Uint8Array
  private readonly cache: Helpers["cache"]
  /** The pages of volumes in memory that are not in the cache. */
  readonly memory: Helpers["memory"]
  readonly names: Helpers["names"]
  private readonly changes: Helpers["changes"]
  private readonly sweep: Sweep
  private readonly answers: Answers
  private readonly loads: DiskLoads
  private readonly trees: Trees
  readonly space: Space
  readonly index: Index
  readonly log: SegmentLog
  private readonly root: Root
  /** For the report: time spent in the disk's own calls. */
  private writeMs = 0
  private flushMs = 0
  private written = 0
  commits = 0

  constructor(
    memory: SharedArrayBuffer,
    readonly at: Layout,
    readonly volume: Volume,
    places: number,
    make: MakeHelpers,
  ) {
    const base = at.base * Int32Array.BYTES_PER_ELEMENT
    this.w = new Int32Array(memory, base)
    this.bytes = new Uint8Array(memory, base)
    this.space = volume.space
    this.index = volume.index
    this.log = volume.log
    this.aside = new Aside(this.space, this.log, volume.isNew)
    this.root = volume.root
    this.isOurs = volume.isNew
    this.hasTakenOver = volume.isNew
    this.clear = volume.clear
    Atomics.store(this.w, Head.MARKED, Flag.DOWN)
    this.loss = volume.loss
    this.doubt = volume.doubt
    if (volume.hasGap) this.savedGroup = volume.highest
    this.leftovers = volume.leftovers
    const { w, index } = this
    const { file } = this.space
    const isTreeCurrent = (): boolean => this.isTreeCurrent
    const helpers = make({ w, at, index, file, places, isTreeCurrent })
    this.names = helpers.names
    this.changes = helpers.changes
    this.memory = helpers.memory
    this.cache = helpers.cache
    this.sweep = new Sweep(this.index, Array.from(volume.nameless), this.names)
    this.answers = new Answers(this.w)
    this.retries = new Retries(this.w, this.answers)
    this.trees = new Trees(this.w, volume)
    this.loads = new DiskLoads(this.w, at, {
      file: this.space.file,
      cache: this.cache,
      names: this.names,
      listings: helpers.listings,
      load: (ino, first, count) => this.load(ino, first, count),
      updateTree: (ino) => this.updateTree(ino),
      trim: () => this.index.tree.trim(NODES_KEPT),
      putDown: () => this.putDown(),
      isStuck: () => this.isRefusing || this.w[Head.FAILED] !== 0,
      isFlushed: () => this.isAllWritten && this.w[Head.FAILED] === 0,
      placesForMapped: () => this.placesForMapped(),
      placesInSave: () => this.placesInSave(),
    })
    this.loads.onAnswered = () => this.onAnswered()
    this.refuse(this.makeSure())
    if (this.isTight) this.growAhead()
    this.tellClean()
    putNs(this.w, Head.LATEST_SAVED, this.volume.latest)
    this.tellLoss()
    this.tellRoom()
  }

  // ---- What the disk has lost ----

  /** Commits that were saved are missing, and nobody has said yet that they know. */
  loss: Loss | undefined
  /** They may be, see `Volume`. */
  private doubt: Int32Array | undefined
  private tellLoss(): void {
    const since = this.loss?.since ?? this.doubt
    this.w.set(since ?? [0, 0], Head.LOSS_SINCE)
    Atomics.store(this.w, Head.LOSS, since ? LossState.FOUND : LossState.NONE)
  }
  /** Called when that shows only after the mount. */
  onDoubt: () => void = () => {}
  /** The device does not give a part of the last commit that the mount has found, and that may never have got to the disk. */
  private tellDoubt(): void {
    if (this.loss || this.doubt) return
    this.doubt = this.volume.beforeLast
    this.tellLoss()
    this.onDoubt()
  }

  /**
   * A person knows what is missing and does not want the commits after the gap. Their room is free from now on. The next
   * commit takes the note out of the root record. Without one, the next mount asks again.
   */
  forgetLoss(): void {
    if (this.root.isOnItsWay) return
    this.doubt = undefined
    if (this.loss) {
      this.loss = undefined
      this.volume.kept.drop(this.log.segments)
      this.root.change((words) => writeLoss(words, undefined))
    }
    this.tellLoss()
  }

  /** Our record is in the file, and nothing that this mount has found can go away or come back any more. */
  private hasTakenOver: boolean
  private clear: Clear
  /**
   * What a mount goes by can be from the last few flushes before it, and so can a commit or a root record that it leaves
   * out. If a power cut takes that back, or brings it back, and leaves what is written from now on, the two do not fit
   * together. Nobody can tell for sure whether the power was cut. So before the first save of every mount as many flushes have
   * to return as can be missing. When both records lead here, and say what `prove` needs, they stay as they are
   * meanwhile, and `flushAhead` can have made these flushes before. Otherwise our record goes to its place first, and nothing
   * else is written until then: the commit before the last one still needs all of its contents.
   */
  private takeOver(): boolean {
    // What can't get a number stays with the programs, and the file as it is.
    this.log.requireNumber()
    if (this.canSettle && !this.flushUntil(() => this.root.isSettled)) return false
    if (!this.claim()) return false
    if (this.hasTakenOver) return true
    if (!this.flushUntil(() => this.root.isLasting)) return false
    this.hasTakenOver = !this.volume.hasGap || this.startOver()
    return this.hasTakenOver
  }

  /** Flushes alone make everything last that this mount has found. */
  private get canSettle(): boolean {
    return !this.hasTakenOver && this.clear === Clear.ON_REPEAT && this.root.isAgreed
  }

  /**
   * After a gap a new commit cannot follow the last one that is left. The commits behind the gap are still there, and the
   * next mount would find the gap again. So the log goes on in a segment of its own, and a new tree leads there.
   * Until the root record names that tree, a mount finds everything as this one did.
   */
  private startOver(): boolean {
    this.log.startOver(this.volume.highest)
    this.trees.begin()
    try {
      while (!this.trees.isWritten) this.trees.step()
    } catch (error) {
      this.trees.drop()
      throw error
    }
    return this.flush()
  }

  // ---- A commit ----

  /** See `Changes`. */
  listen(isSaving: boolean, looksAgain: boolean): boolean {
    return this.changes.listen(isSaving, looksAgain)
  }
  /** Called after waiting programs got their pages or names, also in the middle of a commit, and after syncs got their answer. */
  onAnswered: () => void = () => {}
  readonly retries: Retries
  private leftovers: Int32Array
  /** Records that are not in the log yet, oldest first. The first `applied` of them are in the tree. */
  private unlogged: Int32Array[] = []
  private applied = 0
  /** Blocks that nothing has in use any more once the next flush has returned, but that older commits name. */
  private freed: number[] = []
  get isRefusing(): boolean {
    return this.answers.isRefusing
  }
  get isRefused(): boolean {
    return this.answers.isRefused
  }
  get refusal(): number {
    return this.answers.refusal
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
    if (!mustFit) this.waitsSince = Infinity
    this.guarded(() => this.saveAll(isSync))
    // Before any other try, because the page can end at any moment.
    this.saveSealed()
    // The device has no room where the file had nothing yet. Perhaps there is enough where something was.
    if (this.space.hasLearned) this.guarded(() => this.saveAll(isSync))
    // The disk refused a write, although blocks that it has room for already only wait for some more flushes.
    if (this.canHaveRoom && (isSync || this.hasChanges))
      this.guarded(() => {
        this.flushForRoom(() => !this.isWaitingForRoom)
        this.saveAll(isSync)
      })
    while (this.canSweepForRoom(isSync))
      this.guarded(() => {
        if (!this.takeOver()) return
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
    if (!this.isProven || !this.isOurs || !this.hasTakenOver || this.lacksSegments) return true
    // Even this mount may have used the last number. Let the save refuse before taking any changes.
    if (!this.log.hasNumber) return true
    return this.gatheredBlocks > GATHERED_BLOCKS || this.hasManyRecords
  }
  private get hasManyRecords(): boolean {
    return this.unlogged.reduce((sum, { length }) => sum + length, 0) > GATHERED_WORDS
  }
  private gatheredBlocks = 0

  private tellClean(): void {
    this.answers.tellClean(this.isAllWritten)
  }
  /** Nothing that programs have changed waits for its commit, but for what is still on their lists. */
  private get isAllWritten(): boolean {
    return this.isProven && this.unlogged.length === 0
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
        this.answers.refused(error.errno)
        this.refuse(error.errno)
        return
      }
      if (!isMissing(error)) throw error
      // Names in memory are still right, but where they are on disk is not known. What is there can only be read from now on.
      failForGood(this.w)
      console.error(error)
    }
  }

  /** Whoever only reads has none, needs no room, and flushes for nothing. */
  private get hasChanges(): boolean {
    return isDirty(this.w) || this.unlogged.length > 0
  }
  /** A program has asked for a sync since this volume was opened. */
  private wasAsked = false
  private saveAll(isSync: boolean): void {
    // Also when it is the next save that succeeds, because a program may read only then how its sync went.
    this.wasAsked ||= isSync
    // Looked at once: what programs change from here on waits for the next commit when there was nothing to take over for.
    const { hasChanges } = this
    if (!this.prove() || (hasChanges && !this.takeOver())) return
    const needsRoom = isSync || hasChanges
    if (hasChanges) this.sweepFirst()
    if (!this.makeReady(needsRoom, hasChanges)) return
    const copies = hasChanges ? this.takeChanges() : []
    if (copies.length > 0 || this.unlogged.length > 0) this.saveChanges(copies, true)
    else if (!this.wasAsked || this.vouch()) this.answers.saved()
    this.flushForRoom(() => this.held.count <= HELD_MOST)
    // Nobody needs room before the file is back, and whoever closes it should not wait for more flushes.
    if (!this.space.mayGrow) return this.letNobodyAdd()
    if (!this.isRefusing) return
    // Before anybody is refused, a tree gives back all of the log that is older.
    if (needsRoom && !this.hurryTree()) return
    this.refuse(needsRoom ? this.findRoom() : this.makeSure())
  }

  /** What a save does before it takes anything. `isCommit`: the log can take one more group then. False when the disk has failed. */
  private makeReady(needsRoom: boolean, isCommit: boolean): boolean {
    if (needsRoom && this.lacksSegments) this.findRoom()
    if (this.w[Head.FAILED] !== 0 || !this.hurryTree()) return false
    return !isCommit || this.makeLogReady()
  }
  /** It flushes until that is so. False when the disk has failed. */
  private makeLogReady(): boolean {
    return this.flushUntil(() => this.log.isReady(this.flushes))
  }

  private get held(): Held {
    return this.volume.held
  }
  private get canHaveRoom(): boolean {
    return this.w[Head.FULL] === Errno.NOSPC && this.isProven && this.isWaitingForRoom
  }
  /**
   * The device is full, and folders that nobody can reach still have something. Not in the last save, which a page waits for.
   * Nor for whoever only reads: a program that wants to write there asks with a sync.
   */
  private canSweepForRoom(isSync: boolean): boolean {
    const isFull = this.isRefusing && this.w[Head.FULL] === Errno.NOSPC
    const canWrite = this.isProven && !this.isRefused && (isSync || this.hasTakenOver)
    return isFull && canWrite && this.space.mayGrow && this.canSweep
  }
  /**
   * The same on a device that says only at a write that it is full. By then a save has taken its changes off the lists, and nothing
   * can be saved before those, so the blocks it lacks are written with zeros first, while such folders can still make room.
   */
  private sweepFirst(): void {
    if (this.isRefused || !this.space.mayGrow) return
    const wanted = this.w[Head.DIRTY_PAGE_COUNT]!
    while (this.sweep.isBusy && !this.secure(wanted)) {
      if (!this.makeReady(true, true)) return
      this.sweepNames(SWEEP_FOR_ROOM)
      // What is left waits for a name that this save brings.
      if (!this.isGathering) return
      // The blocks of that are free after some more flushes. `makeReady` waits for them, here and in the save itself.
      this.saveChanges([], true)
    }
  }
  /**
   * As `Space.secure`, but the log comes first. A device writes what still fits before it refuses, so the zeros could take the last
   * blocks that it has. Without one for the log, nothing that makes room could be saved. When even those are refused, fewer may do.
   */
  private secure(blocks: number): boolean {
    if (this.space.isSecure(blocks)) return true
    try {
      this.log.secure(LOG_FIRST)
    } catch (error) {
      if (!(error instanceof NotWritten)) throw error
    }
    return this.space.secure(blocks)
  }
  /** Some blocks are free only after a few more flushes: those of the last commits, or of the tree before this one. */
  private get isWaitingForRoom(): boolean {
    return this.held.count > 0 || this.trees.hasOutdated
  }
  /** As `makeSure`, but nothing is refused as long as something only waits to be free. It flushes no more often than it has to. */
  private findRoom(): number {
    let errno = 0
    this.flushForRoom(() => {
      errno = this.makeSure()
      return errno === 0 || !this.isWaitingForRoom
    })
    return errno
  }
  /** `flushUntil` for more room. Whoever wants that goes on without it when the disk does not take the root record. */
  private flushForRoom(isDone: () => boolean): void {
    try {
      this.flushUntil(isDone)
    } catch (error) {
      if (!(error instanceof NotWritten)) throw error
    }
  }

  /**
   * Flush for what waits for more flushes, and not for more commits, and no more often than that takes. Programs that
   * need a page get it in between. False when a flush has failed.
   */
  private flushUntil(isDone: () => boolean): boolean {
    while (!isDone()) {
      if (!this.flushAgain()) return false
      this.serveLoads(false)
    }
    return true
  }
  /**
   * The root record goes along, if only as it was: with nothing to write, a system may do nothing at all. A change of it waits
   * for our mark. Before that, the newest record can be the only one that is there for sure.
   */
  private flushAgain(): boolean {
    if (this.isOurs || this.hasTakenOver) this.root.write(this.savedGroup)
    if (!this.root.isOnItsWay) this.root.repeat()
    return this.flush()
  }

  /**
   * Nothing has changed, and a program wants to hear that what it sees is saved. Some of that may be from an owner who
   * thinks that writing it has failed, and who would write over it after coming back. With our mark there, it cannot. When only a
   * root record keeps the last commit, both have to say so first: the device may not give one of them again.
   */
  private vouch(): boolean {
    if (this.w[Head.MARKED] !== 0) return true
    return this.claim() && this.flush() && this.flushUntil(() => this.root.isConfirmed)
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
    // Before anybody hears that nothing is on its way any more.
    this.countCommit()
    this.answers.saved()
  }
  private countCommit(latest?: Int32Array): void {
    this.commits++
    this.sweep.committed()
    this.tellSaved(latest)
    Atomics.add(this.w, Head.COMMITS, 1)
  }

  /** Ordinary changes that share their commit with mapped files, until the save that has both is over. */
  private sealed: Sealed | undefined
  /**
   * Writes the contents of all that has changed, before any mapped file gets a place in the same commit. Their records wait for the log.
   * It needs no flush that the save itself would not need.
   */
  private seal(): void {
    if (!this.prove() || !this.takeOver() || !this.canShare) return
    this.saveChanges(this.takeChanges(), false)
    this.sealed = { count: this.unlogged.length, latest: this.index.latest.slice() }
  }
  /**
   * The disk has refused the commit that has mapped bytes too. What was sealed has its places already, so it gets a commit of its own.
   * Whoever waits still hears of the refusal, because all the rest isn't saved.
   */
  private saveSealed(): void {
    const { sealed } = this
    this.sealed = undefined
    if (sealed && this.isRefused && this.w[Head.FAILED] === 0)
      this.guarded(() => this.commitSealed(sealed))
  }
  private commitSealed({ count, latest }: Sealed): void {
    if (!this.makeLogReady()) return
    const { unlogged, applied } = this
    this.unlogged = unlogged.slice(0, count)
    try {
      this.append()
    } catch (error) {
      this.unlogged = unlogged
      throw error
    }
    this.unlogged = unlogged.slice(count)
    this.applied = applied - count
    if (this.flush()) this.countCommit(latest)
  }

  /**
   * A flush has returned for all commits. Before the first new commit this can include the time of an empty /tmp made
   * only in memory. Every change a program makes comes after it.
   */
  private tellSaved(latest: Int32Array = this.index.latest): void {
    this.w.set(latest, Head.LATEST_SAVED)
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
  /**
   * Folders that nobody can reach still have something, and there can be a commit that takes it away. Without one they stay as they are:
   * what was taken away would wait for a save that is refused, and programs would hear that something of theirs isn't saved.
   */
  private get canSweep(): boolean {
    return this.sweep.isBusy && this.log.hasNumber
  }
  /** Take some names away in folders that nobody can reach. The next commit saves that. */
  private sweepNames(most: number): void {
    this.apply()
    for (let left = most; left > 0 && this.sweep.isBusy;) {
      const records = this.sweep.step(left)
      if (records.length > 0) this.unlogged.push(records)
      this.apply()
      // About what a name takes with the file behind it. One without any counts too.
      left -= Math.max(1, Math.floor(records.length / NAME_RECORDS))
    }
  }
  /**
   * Go on with the old folders, but only after a save of our own. Whoever only reads writes nothing, or a hidden page that had
   * this volume before could not go on with it. False when there is nothing to do.
   */
  private sweepSome(): boolean {
    if (!this.isOurs || !this.hasTakenOver || !this.canSweep) return false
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
  private get isTreeCurrent(): boolean {
    return this.applied === this.unlogged.length
  }
  /** The browser can end the file in the middle of this. Then the same is done again, by the next save or by whoever reads before that. */
  private apply(): void {
    this.applyLeftovers()
    for (; this.applied < this.unlogged.length; this.applied++)
      this.index.apply(this.unlogged[this.applied]!, this.freeing)
    this.index.tree.trim(NODES_KEPT)
  }

  /**
   * When the disk does not have what this needs, the next save finds that too. Whatever the changes that the tree lacks are not
   * about can still be read then.
   */
  private updateTree(ino: number): boolean {
    try {
      if (!this.isTreeCurrent) this.apply()
      return true
    } catch (error) {
      if (!isMissing(error)) throw error
      return !isAbout(fileAt(this.w, this.at, ino), this.unlogged.slice(this.applied))
    }
  }

  private append(): void {
    const started = performance.now()
    const { length } = this.log
    this.root.write(this.savedGroup)
    this.log.append(this.unlogged, this.flushes + 1)
    this.unlogged = []
    this.gatheredBlocks = 0
    this.applied = 0
    this.written += this.log.length - length
    this.writeMs += performance.now() - started
  }
  /**
   * When the next group proves a save, both records must confirm it before that group goes. The wipe itself
   * must then survive a power cut before any new contents can make the old group look whole again.
   */
  private claim(): boolean {
    if (!this.writeMark()) return false
    if (this.clear !== Clear.AFTER_CLAIM) return true
    if (!this.flushUntil(() => this.root.isSettled)) return false
    this.log.clearNext()
    const safe = isThereFrom(this.flushes + 1)
    if (!this.flushUntil(() => this.flushes >= safe)) return false
    this.clear = Clear.ON_REPEAT
    return true
  }

  /**
   * Until the file has our mark, nothing is written but what `prove` writes. Whoever had this volume before takes an
   * unchanged mark for a file that nobody has changed, also in the blocks that are free. When only one of the two records
   * leads to the volume, that one has to be old enough before ours goes to the other place. False when a flush has failed.
   */
  private writeMark(): boolean {
    if (this.isOurs) return true
    // Perhaps only the newest record tells of a gap. Until that one is old enough, ours would go over it, and a disk that
    // refuses the write in the middle would leave nobody who knows of the gap. One whose tree is missing never is.
    const { root, volume } = this
    const mustStay = volume.hasGap && root.isNewestInUse
    if (!this.flushUntil(() => (mustStay ? root.isNewestSafe : root.isReady))) return false
    const isSettled = this.canSettle && root.isSettled
    this.root.mustBeNewest()
    // Every owner who writes comes by here, and the first time nothing of theirs has taken any room yet.
    this.aside.look()
    this.root.claim(this.savedGroup)
    this.isOurs = true
    if (isSettled) this.hasTakenOver = true
    return true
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
    return this.at.pages + this.trees.size + 1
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
    // A longer file does not help on a full device. The next save asks whether it still is.
    if (performance.now() < this.growAt || this.space.isDeviceFull) return false
    return !this.space.isAhead(this.promised, this.w[Head.DIRTY_PAGE_COUNT]!)
  }
  /**
   * The next save has room in the file as it is. Not the first one, which can make the file longer. Nor one when nobody may
   * add anything, also because the disk refuses or has failed: whoever wants to asks with a sync, and would take an answer
   * before the file has grown for a full disk.
   */
  get canSaveNow(): boolean {
    const { w } = this
    if (!this.isProven || !this.hasTakenOver || w[Head.FULL] !== 0) return false
    return this.space.isEnough(0, w[Head.DIRTY_PAGE_COUNT]!)
  }
  /** Before this the disk is not asked again to let the file grow for later saves. */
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

  /** The number of commits when mapped files began to wait for the other changes, or Infinity. */
  private waitsSince = Infinity
  /** The page is left once more. What was changed since the last time has to be saved first, as if there had been no last time. */
  leftAnew(): void {
    this.waitsSince = Infinity
  }
  /**
   * In the last save: so many pages mapped files may change before the disk's next one. They come past the refusal that programs get by
   * then, so only what is free now counts, without what all the rest takes. `undefined` while other changes have to be saved first: a
   * commit goes through as a whole or not at all, so what the disk refuses after that are mapped bytes. A program that goes on writing
   * would hold them up for ever, so they wait for one commit and not for the changes that come during it.
   */
  private placesForMapped(): number | undefined {
    if (this.w[Head.FAILED] !== 0) return 0
    if (this.hasChanges && this.commits <= this.waitsSince) return this.placesBesideChanges()
    if (!this.isProven) return undefined
    this.waitsSince = Infinity
    this.guarded(() => this.flushForRoom(() => this.placesNow > 0 || !this.isWaitingForRoom))
    if (this.w[Head.FAILED] !== 0) return 0
    return this.isProven ? this.placesNow : undefined
  }
  /**
   * The same in the commit of the other changes, because a page that is left may get no second one. A device can be full without this
   * volume knowing it, so only blocks that were written once count here. What was refused before the last save gets its try there first.
   */
  private placesBesideChanges(): number | undefined {
    this.waitsSince = this.commits
    if (this.isRefused) return this.isProven && !this.space.mayGrow ? 0 : undefined
    if (this.isRefusing) return undefined
    this.space.beginSave(true)
    this.guarded(() => this.seal())
    // As in `save`. From here on `certain` is all that is free.
    if (this.space.hasLearned) this.guarded(() => this.seal())
    if (!this.sealed) return undefined
    const places = Math.min(SHARED_MOST, this.placesAmong(this.space.certain))
    // Without any now, there may be some after this save.
    return places === 0 ? undefined : places
  }
  /** Beside all that waits there is room enough that nobody is refused. And on a full device the log has room for a commit. */
  private get canShare(): boolean {
    const { space, log } = this
    if (!space.isReserveWritten || !log.isAheadWritten) return false
    return space.hasRoom(this.promised + this.w[Head.DIRTY_PAGE_COUNT]!)
  }
  /**
   * In every other save. As long as nobody is refused, there is a free block for each page in memory. After that, mapped files may not
   * change more than fits beside what waits: the disk would refuse the commit as a whole, and all later ones too, also one that makes room.
   */
  private placesInSave(): number {
    const places = this.placesUnlessRefused
    if (places > 0) return places
    // A file that is gone gives room, and so does what was replaced.
    this.save()
    // With nothing to save it doesn't wait for blocks that only some more flushes set free.
    if (this.isProven)
      this.guarded(() =>
        this.flushForRoom(() => this.placesUnlessRefused > 0 || !this.isWaitingForRoom),
      )
    return this.placesUnlessRefused
  }
  private get placesUnlessRefused(): number {
    if (this.w[Head.FAILED] !== 0) return 0
    return this.isRefusing ? this.placesNow : Infinity
  }
  private get placesNow(): number {
    return this.space.isShortOfSegments ? 0 : this.placesAmong(this.space.free)
  }
  private placesAmong(blocks: number): number {
    return Math.max(0, blocks - this.w[Head.DIRTY_PAGE_COUNT]! - this.trees.size - 1)
  }

  private refuse(errno: number): void {
    // What the commit that is being written gives up only comes to `held` with its flush.
    const canHelp = this.isWaitingForRoom || this.freed.length > 0 || this.canSweep
    this.answers.refuse(errno, canHelp)
  }

  /**
   * The file does not grow in its last save, so there can be less room afterwards than programs could still fill. From then
   * on they have to ask, and wait until the file is back. If they just went on, more could be waiting for the disk than it
   * has room for, and then nothing could be saved any more, not even that a file is gone.
   */
  private letNobodyAdd(): void {
    const { space } = this
    if (space.mayGrow || this.isRefusing || space.hasRoom(this.promised)) return
    this.answers.refuse(Errno.NOSPC, true)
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
      this.apply()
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
      if (this.unlogged.length === 0) Atomics.store(this.w, Head.FAILED, Failed.IN_DOUBT)
      failForGood(this.w)
      console.error("flush failed", error)
      return false
    } finally {
      const took = performance.now() - started
      this.flushMs += took
      this.w[Head.FLUSH_MAX_US] = Math.max(this.w[Head.FLUSH_MAX_US]!, took * 1000)
    }
    this.flushes++
    this.savedGroup = Math.max(this.savedGroup, this.log.group)
    this.root.flushed()
    // From now on the kernel answers a sync with nothing to save by itself. So `vouch` has nothing left to do then.
    if (this.isOurs && this.clear !== Clear.AFTER_CLAIM && this.root.isConfirmed)
      Atomics.store(this.w, Head.MARKED, Flag.UP)
    // With records that are not in the log yet, the last commit itself still names some of these.
    if (this.unlogged.length === 0) this.held.add(this.freed.splice(0))
    const hasRoom = this.held.flushed()
    this.trees.flushed(this.loss)
    // Whoever had the volume before may come back while the newest mark is its own, and it still needs all of the file. So can the
    // commit before the last one.
    const isAllOurs = this.isOurs && !this.root.isConfirming
    if (hasRoom && (isAllOurs || this.hasTakenOver)) this.space.shrink(this.promised)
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
    // Its contents went through the old handle too. The records still wait, and the next commit has them.
    this.sealed = undefined
    this.space.forgetRefusal()
    this.trees.drop()
    return this.root.isStill()
  }

  /**
   * Whoever had this volume before may have written its last commit without flushing it, or its flush may have failed.
   * Everything from now on builds on that commit, so it is written again and flushed first. A commit that the mount left
   * out waits for the new owner's record before its place is wiped. When the device doesn't give a block that somebody else
   * wrote, the page hears of it and whoever reads there gets an error. Other changes can still be saved.
   */
  private prove(): boolean {
    if (this.isProven) return true
    this.space.coverFile()
    const isLastSaved = this.log.group <= this.savedGroup
    const isInDoubt = !this.volume.repeat(this.unlogged, isLastSaved, this.clear)
    // After its first flush, whatever none has covered is this mount's own. A sync that waits for that must not say that it is saved.
    if (isInDoubt && this.flushes > 0) throw new NotWritten(Errno.IO, "a block cannot be read")
    if (!this.flush()) return false
    this.isProven = true
    // The file may have ended in the flush of the last commit, and no other commit has to come after it.
    if (this.unlogged.length === 0) this.tellSaved()
    if (!isInDoubt) return true
    this.root.mustConfirm(this.log.group)
    this.tellDoubt()
    return true
  }

  /**
   * Tell every sync up to number `want` how the last save went. Before it says that a write was refused, the browser was asked.
   * `unsaved` is why something never came as far as this save, or 0.
   */
  answer(want: number, unsaved: number = NO_ERROR): number {
    const result = this.answers.tell(want, this.isAllWritten, unsaved)
    this.onAnswered()
    return result
  }

  private note(): void {
    const w = this.w
    w[Head.WRITE_US] = this.writeMs * 1000
    w[Head.FLUSH_US] = this.flushMs * 1000
    w[Head.LOG_BYTES] = this.written
    w[Head.PAGES_OUT] = this.evicted
    w[Head.PAGES_IN] = this.loaded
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
    // Reclaim once per request. Between runs this could evict the first pages we
    // just loaded, before the caller has had a chance to use them.
    const most = Math.min(count, LOAD_MOST)
    cache.makeRoom(space.isInMemory ? most + LOAD_MAPS : 0)
    if (!space.isInMemory) return cache.load(ino, first, count)
    // Each `load` is one run. In memory those after it cost less than another question for each.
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
  get loader(): OwnLoader {
    return this.loads.loader
  }
  /** Answer the programs that wait for pages or names. In the middle of a commit, those for whom there is no room have to wait. */
  serveLoads(mayCommit = true): boolean {
    return this.loads.serve(mayCommit)
  }

  // ---- The tree on disk ----

  /** One begins once the log has grown by so many bytes. */
  get checkpointAt(): number {
    return this.trees.checkpointAt
  }
  set checkpointAt(bytes: number) {
    this.trees.checkpointAt = bytes
  }
  get checkpoints(): number {
    return this.trees.count
  }

  /** One short piece of work that nobody waits for, if any is due. False when there is nothing to do. */
  step(): boolean {
    const w = this.w
    this.cache.makeRoom()
    if (this.memory.step()) return true
    if (w[Head.FAILED] !== 0 || this.isRefused || this.trees.isPaused) return false
    // The tree first, or the log would grow for as long as there is something to take away.
    if (this.isProven) return this.advance() || this.sweepSome()
    this.guarded(() => void this.prove())
    this.tellClean()
    return true
  }
  /** More blocks wait for some flushes than are free. Whoever fills the disk next would have to wait for those. */
  get isShortOfFree(): boolean {
    return this.canFlushAhead && this.held.count > this.space.unused
  }
  /** The first save would wait for some flushes that can be made before it. They change nothing in the file, so they need no mark. */
  get isUnsettled(): boolean {
    return this.canFlushAhead && !this.hasChanges && this.canSettle && !this.root.isSettled
  }
  private get canFlushAhead(): boolean {
    if (!this.isProven || this.isRefused || this.w[Head.FAILED] !== 0) return false
    return performance.now() >= this.aheadAt
  }
  private aheadAt = 0
  /** One of those flushes, while nobody waits. */
  flushAhead(): void {
    this.guarded(() => {
      try {
        this.flushAgain()
      } catch (error) {
        if (!(error instanceof NotWritten)) throw error
        this.aheadAt = performance.now() + PAUSE_MS
      }
    })
    // The blocks of an old tree may be free with it.
    this.tellRoom()
  }

  /**
   * Room on the device is missing for what a deletion needs once the device is full, see `Aside`. Only an owner who has saved
   * something for a program, and has nothing more to save now, sees to that.
   */
  get lacksAside(): boolean {
    if (this.space.isInMemory || this.commits === 0 || !this.isProven) return false
    if (
      !this.isOurs ||
      this.hasChanges ||
      this.isRefused ||
      this.w[Head.FAILED] !== 0 ||
      this.space.isDeviceFull
    )
      return false
    return !this.aside.isDone && performance.now() >= this.asideAt
  }
  private readonly aside: Aside
  private asideAt = 0
  /** The file has to be longer for that. */
  get needsRoomAside(): boolean {
    return this.aside.needsRoom && !this.space.hasRoomAside(this.promised)
  }
  growForAside(): void {
    this.tryAside(
      () => this.space.growForAside(this.promised),
      () => void (this.asideAt = performance.now() + ASIDE_AGAIN_MS),
    )
  }
  /** One piece of it, on the disk when this returns. */
  setAside(): void {
    this.tryAside(
      () => void (this.aside.step() && this.flush()),
      () => {
        this.asideAt = performance.now() + ASIDE_AGAIN_MS
        this.giveBackAside()
      },
    )
  }
  /** Without room for it everything goes on as before, and nobody has to hear of that. */
  private tryAside(work: () => void, refused: () => void): void {
    this.guarded(() => {
      try {
        work()
      } catch (error) {
        if (!(error instanceof NotWritten)) throw error
        refused()
      }
    })
  }
  /** Not again with this mount, or it would be written every minute. */
  private giveBackAside(): void {
    if (this.aside.giveBack()) this.asideAt = Infinity
  }

  /** False when there is nothing to do for the tree on disk. */
  private advance(): boolean {
    if (!this.trees.isWriting && !this.begin()) return false
    // It is written, and the commit that is due soon flushes it as well.
    if (this.trees.isWritten && this.hasChanges) return false
    try {
      this.stepTree()
    } catch (error) {
      if (!(error instanceof HandleLost)) throw error
      this.isProven = false
    }
    return true
  }
  private stepTree(): void {
    const started = performance.now()
    try {
      // Written, and no commit came that would have flushed it.
      if (this.trees.isWritten) this.flushAgain()
      else this.trees.step()
    } catch (error) {
      if (!(error instanceof NotWritten)) throw error
      this.trees.giveUp()
    }
    this.w[Head.CHECKPOINT_US]! += Math.round((performance.now() - started) * 1000)
  }

  /**
   * On a full disk the log goes on in what is kept for the next tree, and only a new tree gives that back. Without one
   * in time not even a deleted file could be saved. So it is finished before the next commit, and the old one given up,
   * however long that takes. Also before the first one: a tab may never live long enough for a second commit. The same
   * when the log has become long. False when a flush has failed.
   */
  private hurryTree(): boolean {
    if (!this.lacksSegments && !this.log.isLong) return true
    if (this.trees.isWriting || this.trees.hasOutdated) this.finishTree()
    // That one gave back only the log before its own place. A new one gives back what has come since.
    if (this.w[Head.FAILED] === 0 && this.begin()) this.finishTree()
    return this.w[Head.FAILED] === 0
  }
  private finishTree(): void {
    const { trees } = this
    while (trees.isWriting && this.w[Head.FAILED] === 0) this.stepTree()
    this.flushForRoom(() => !trees.hasOutdated)
  }

  /** A whole segment that the log no longer needs would help. */
  private get lacksSegments(): boolean {
    return this.isRefusing || this.space.isShortOfSegments
  }

  private begin(): boolean {
    // The tree must be as some commit left it, and nothing goes to the file before our mark.
    if (!this.isOurs || !this.hasTakenOver || this.unlogged.length > 0) return false
    if (!this.trees.isDue(this.lacksSegments)) return false
    this.trees.begin()
    return true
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
      this.volume.kept.own,
      this.trees.ownBlocks(),
    )
  }
}
