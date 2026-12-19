import { Errno, VfsErrnoError } from "../../errno.js"
import { BLOCK_SIZE } from "../../types.js"
import type { AllocatorSnapshot } from "../allocator.js"
import { EXTENT_STATE_RECLAIMING } from "../codec.js"
import type { CommitBarrier } from "./commit-root.js"
import { isNoSpace } from "./failed-commit.js"
import type { LiveBlocks, TreeChange } from "./live-blocks.js"
import { RESERVE_BYTES, type SpaceReserve } from "./space-reserve.js"

const RESERVE_BLOCKS = RESERVE_BYTES / BLOCK_SIZE
/** A page of the free list names 193 intervals, and one page in 131 is there to name the others. */
const INTERVALS_PER_PAGE = 190
/** What a collection writes beside its free lists; see `collectionBlocks`. */
const FIXED_COLLECTION_BLOCKS = 30
/**
 * The tree pages that deleting one file rewrites, at most: paths of up to four pages in six trees,
 * the one to the file's blocks on both sides, and 10 more where that splits or empties pages.
 */
const DELETE_BLOCKS = 38

/** How many blocks commits that used the reserve may leave behind before they are collected. */
const WORN_BLOCKS = 64

/** The length of a volume's extent files, and how much of them may be allocated, in blocks. */
interface FileBlocks {
  readonly length: number
  readonly free: number
}

/** What the rule needs from its volume. Every call comes from the commit chain. */
export interface CommitRoomHost {
  workingFiles(): FileBlocks
  /** Blocks as the last commit left them. */
  saved(): AllocatorSnapshot
  /** The blocks that the saved trees hold. */
  findSaved(): Promise<LiveBlocks>
  /** How many more open revisions keep, of those that were saved at some time. */
  countHeld(saved: LiveBlocks): Promise<number>
  /** What the next commit would change about that. */
  compare(): Promise<TreeChange>
  /** Whether writes or stage appends wait for a commit. A collection must not run before it. */
  hasUncommittedWork(): boolean
  /** Whether the disk is healthy and may be written to. */
  canCollect(): boolean
  collect(): Promise<void>
}

/** Writes a commit and freezes it. A `checked` one asks `requireRoom` first. */
export type CommitAttempt = (checked: boolean) => Promise<CommitBarrier>

/**
 * Decides which commits may use the space a volume holds in reserve.
 *
 * A saved file gives its space back only once a commit without it has landed and its blocks are
 * collected. While other writes wait for space, that commit has to carry them too, since a commit
 * saves the whole tree: on a full site it finds no room, and the delete would free nothing.
 *
 * The room of a volume is all it holds beside live data: the reserve, free blocks, and blocks that
 * only wait for a collection. What an open revision holds is live. No commit may add data unless a
 * full reserve's worth of room stays, together with what the site has left. One that leaves as much
 * room as there was may always land. So once a volume has that room, a delete finds it, if no revision
 * holds what it deletes. All of this follows from the saved trees, the ones to save and the open
 * revisions: it does not matter when, or in which session, something was deleted.
 *
 * Blocks that wait for a collection are of no use to a commit, and no collection can run while writes
 * wait. So what a commit that used the reserve left behind is collected before the next write, also by
 * the next session if this one ends in between. Only where the reserve could be taken back at once may
 * a few such commits share a collection.
 *
 * ZFS keeps slop space, and btrfs a global reserve, for the same reason.
 */
export class CommitRoom {
  /** How much the reserve held before the last commit used it. `settle` is owed then. */
  private lentFrom: number | undefined
  /** A commit may have used the reserve and not been collected, in an earlier session for all we know. */
  private unsettled = true
  /** The most that was at hand since the last collection, up to a full reserve. */
  private most = 0
  /** What the volume has saved, looked up once for each commit that others fail after. */
  private found: { readonly saved: AllocatorSnapshot; readonly live: LiveBlocks } | undefined

  constructor(
    private readonly host: CommitRoomHost,
    private readonly reserve: SpaceReserve,
  ) {}

  /** Whether the commit that was just frozen has to be settled. */
  get owed(): boolean {
    return this.lentFrom !== undefined
  }

  /** Whether the reserve is not whole, so the volume's files may not get any longer. */
  get siteIsFull(): boolean {
    return this.reserve.short
  }

  /**
   * Refuse a commit that takes free blocks while less than a full reserve's worth is at hand. `commit`
   * then finds out whether more becomes free.
   */
  async requireRoom(): Promise<void> {
    const { host } = this
    // Formatting does not wait for the reserve, and comes after no other session.
    if (host.saved().allocatedBlocks === 0n) {
      this.unsettled = false
      return
    }
    const working = host.workingFiles()
    const held = await this.reserve.blocks()
    if (held === undefined || working.free + held >= RESERVE_BLOCKS) return
    const saved = filesOf(host.saved())
    if (working.length <= saved.length && working.free >= saved.free) return
    throw new VfsErrnoError(Errno.ENOSPC, "The room left is kept for deleting files")
  }

  /**
   * Freeze a commit. One that finds no space tries again with the reserve if it may. The caller
   * awaits its barrier, then `settle`s, in the same chain turn.
   */
  async commit(attempt: CommitAttempt): Promise<CommitBarrier> {
    try {
      return await attempt(true)
    } catch (error) {
      const held = isNoSpace(error) ? await this.reserve.blocks() : undefined
      if (held === undefined) throw error
      // Whatever keeps the trees from being read, the commit failed for lack of space.
      const kept = await this.blocksToKeep(held).catch(() => undefined)
      if (kept === undefined) throw error
      await this.reserve.keepOnly(kept)
      return await this.commitLent(attempt, Math.min(held, RESERVE_BLOCKS))
    }
  }

  private async commitLent(attempt: CommitAttempt, held: number): Promise<CommitBarrier> {
    try {
      const barrier = await attempt(false)
      this.lentFrom = held
      return barrier
    } catch (error) {
      await this.takeBack(held)
      throw error
    }
  }

  /** After a commit landed: if it used the reserve, free what it left behind and hold that again. */
  async settle(): Promise<void> {
    const held = this.lentFrom
    if (held === undefined) return
    this.lentFrom = undefined
    if ((await this.takeBack(held)) && !(await this.isWorn())) return
    this.unsettled = true
    await this.collect()
  }

  /** Whether `settleEarlier` has to run before the next operation. */
  get owesCollection(): boolean {
    if (!this.unsettled || this.reserve.unavailable) return false
    return this.host.canCollect() && !this.host.hasUncommittedWork()
  }

  /** What `settle` could not do, or an earlier session did not get to. */
  async settleEarlier(): Promise<void> {
    const { host } = this
    const files = host.workingFiles()
    if (files.free < RESERVE_BLOCKS) await this.reserve.take()
    const atHand = await this.atHand()
    if (atHand === undefined) return
    // A commit that used the reserve left enough for this, and less might be all that a delete has.
    if (atHand < RESERVE_BLOCKS && atHand >= collectionBlocks(files)) return this.collect()
    this.unsettled = false
    this.most = atHand
  }

  private async collect(): Promise<void> {
    if (!this.host.canCollect()) return
    try {
      await this.host.collect()
      this.unsettled = false
      this.most = (await this.atHand()) ?? 0
    } catch {
      // It left the saved state as it was. The next operation that finds nothing waiting tries again.
    }
  }

  /**
   * A collection only frees space, so its commits may use all there is. Compaction commits here too
   * and adds blocks before it frees any, but nothing calls it. It has to ask for room once something
   * does.
   */
  async commitCollection(attempt: CommitAttempt): Promise<CommitBarrier> {
    try {
      return await attempt(false)
    } catch (error) {
      if (!isNoSpace(error) || !(await this.reserve.blocks())) throw error
    }
    await this.reserve.keepOnly(0)
    return attempt(false)
  }

  /** What a commit that may use the reserve finds. Undefined while the disk does not say. */
  private async atHand(): Promise<number | undefined> {
    const { free } = this.host.workingFiles()
    if (free >= RESERVE_BLOCKS) return RESERVE_BLOCKS
    const held = await this.reserve.blocks()
    return held === undefined ? undefined : Math.min(free + held, RESERVE_BLOCKS)
  }

  private async isWorn(): Promise<boolean> {
    const atHand = await this.atHand()
    if (atHand === undefined) return false
    this.most = Math.max(this.most, atHand)
    return atHand < this.most - WORN_BLOCKS
  }

  /** Hold `blocks` again, or else what there is room for. */
  private async takeBack(blocks: number): Promise<boolean> {
    if (await this.reserve.restore(blocks)) return true
    await this.reserve.take()
    return false
  }

  /** How much of the `held` reserve stays back from this commit. Undefined if it may use none of it. */
  private async blocksToKeep(held: number): Promise<number | undefined> {
    const { host } = this
    const { added, dropped } = await host.compare()
    // This is what the room is kept for, and its collection fits beside it.
    if (added <= dropped && added <= DELETE_BLOCKS) return 0
    if (added > dropped && !(await this.leavesRoom(added - dropped, held))) return undefined
    const files = host.workingFiles()
    return Math.max(0, collectionBlocks(files) - files.free)
  }

  private async leavesRoom(growth: number, held: number): Promise<boolean> {
    const saved = this.host.saved()
    if (this.found?.saved !== saved) this.found = { saved, live: await this.host.findSaved() }
    const { live } = this.found
    const used = live.count + (await this.host.countHeld(live)) + halfRemoved(saved)
    const missing = RESERVE_BLOCKS - (filesOf(saved).length + held - used - growth)
    return missing <= 0 || this.reserve.alsoHolds(missing)
  }
}

/** Blocks of extents that a collection emptied but could not remove. Nothing can use them. */
function halfRemoved({ extents, extentCursors }: AllocatorSnapshot): number {
  let blocks = 0
  for (const [id, { state, allocatedBlocks }] of extents)
    if (state === EXTENT_STATE_RECLAIMING) blocks += extentCursors.get(id) ?? allocatedBlocks
  return blocks
}

function filesOf(saved: AllocatorSnapshot): FileBlocks {
  let free = saved.reservedBlocks.length
  for (const { blockCount } of saved.freeIntervals) free += Number(blockCount)
  return { length: Number(saved.allocatedBlocks), free }
}

/**
 * What the collection right after a commit writes, at worst. It commits twice: to move the fallback
 * root past the state saved before, and to save what it frees.
 *
 * The free list is the only record that grows with the volume. Each free interval has at least a
 * block of its own, so the first commit names at most `free`. The second also names what it frees,
 * which cannot be allocated before it lands: in the worst case every second block in use.
 *
 * Beside it each commit writes a root, up to four pages for the 256 extents of the largest volume,
 * one for its spare blocks, and one for rounding up the free list. The allocator keeps 12 blocks to
 * spare, and 4 more for a collection: 30 together.
 *
 * That is up to 1,410 blocks for a full volume of 2 GiB, the largest there is.
 */
function collectionBlocks({ length, free }: FileBlocks): number {
  const intervals = 2 * free + Math.ceil((length - free) / 2)
  return FIXED_COLLECTION_BLOCKS + Math.ceil(intervals / INTERVALS_PER_PAGE)
}
