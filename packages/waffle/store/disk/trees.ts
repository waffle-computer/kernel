import { Head, PAGE } from "../../kernel/core.ts"
import { Checkpoint } from "./checkpoint.ts"
import type { Volume } from "./disk.ts"
import { type Loss, writeLoss } from "./loss.ts"
import { R } from "./root.ts"
import type { LogPlace } from "./segment-log.ts"
import { SEGMENT, SEGMENT_BLOCKS } from "./space.ts"

/** Bring the tree on disk up to date once the log has grown by this much. A mount reads at most about this much of it. */
const CHECKPOINT_BYTES = 4 << 20
/** On a full disk the log must not take what is left. */
const CHECKPOINT_BYTES_WHEN_FULL = SEGMENT / 2
/** Wait this long after a tree for which there was no room. */
const PAUSE_MS = 1000

/**
 * The trees on disk, one after the other. A new one is written in short steps while commits go on. Once a flush has
 * returned for all of it, the root record leads there, and once both places say so, the one before it is given up.
 */
export class Trees {
  /** How many the root record has led to, for the report. */
  count = 0
  checkpointAt = CHECKPOINT_BYTES
  private next: Checkpoint | undefined
  /** Length of the log when the last one began, and when the last one before that did. Before `pausedUntil` none begins. */
  private base = 0
  private baseBefore = 0
  private pausedUntil = 0
  /** Blocks and a place in the log that only an older root record needs. */
  private outdated: { blocks: number[]; place: LogPlace } | undefined
  /** Blocks of the map that the newest tree has. */
  private mapBlocks: readonly number[]

  constructor(
    private readonly w: Int32Array,
    private readonly volume: Volume,
  ) {
    this.mapBlocks = volume.mapBlocks
  }

  /** One is being written, or waits for its name. */
  get isWriting(): boolean {
    return this.next !== undefined
  }
  /** All of it is written, and the next flush can give it its name. */
  get isWritten(): boolean {
    return this.next?.mapPlace !== undefined
  }
  /** The one before the last still has its blocks and its log. */
  get hasOutdated(): boolean {
    return this.outdated !== undefined
  }
  get isPaused(): boolean {
    return performance.now() < this.pausedUntil
  }
  /** Blocks that the next one takes at most. */
  get size(): number {
    return this.volume.index.tree.nodes + this.mapBlocks.length
  }

  /** The log has grown enough. One tree after the other, or the old ones would never be given up when each commit makes it grow a lot. */
  isDue(isRefusing: boolean): boolean {
    const limit = isRefusing
      ? Math.min(this.checkpointAt, CHECKPOINT_BYTES_WHEN_FULL)
      : this.checkpointAt
    return !this.outdated && this.volume.log.length - this.base > limit
  }
  /** The tree must be as some commit left it, and nothing goes to the file before our mark. */
  begin(): void {
    const { space, index, log, kept, held } = this.volume
    const unnamed = (this.outdated?.blocks ?? []).concat(kept.own, held.blocks)
    this.next = new Checkpoint(space, index, log, this.mapBlocks, unnamed)
    this.baseBefore = this.base
    this.base = log.length
  }
  /** One short piece of work. Throws `NotWritten`, and then the tree has to be dropped. */
  step(): void {
    this.next?.step()
  }
  /** There was no room for it. The next one may take blocks that were freed during this one. */
  giveUp(): void {
    this.drop()
    this.pausedUntil = performance.now() + PAUSE_MS
  }
  drop(): void {
    this.next?.drop()
    this.next = undefined
    this.base = this.baseBefore
  }

  /**
   * After every flush. Both root records can be younger than the last few flushes, as in a new volume. If the tree and the
   * record that does not lead to it were missing, nothing could be opened. Some more flushes, and one of the two is old enough.
   * True when a new tree has its name, so that the one before it only waits to be free.
   */
  flushed(loss: Loss | undefined): boolean {
    if (!this.next || !this.isWritten || !this.volume.root.isReady) return false
    this.name(this.next, loss)
    return true
  }
  /** It is on disk. From now on the root record leads to it, and a mount reads the log from where it began. */
  private name(tree: Checkpoint, loss: Loss | undefined): void {
    const { place, root, nodes, mapPlace, mapBlocks, dead, written, nextFile, latest } = tree
    tree.landed()
    this.next = undefined
    this.baseBefore = this.base
    this.mapBlocks = mapBlocks
    this.outdated = { blocks: (this.outdated?.blocks ?? []).concat(dead), place }
    this.volume.root.change(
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
        writeLoss(words, loss)
      },
      () => this.forgetOutdated(),
    )
    this.count++
    this.w[Head.CHECKPOINTS] = this.count
    this.w[Head.CHECKPOINT_BYTES]! += (written.length + mapBlocks.length) * PAGE
  }

  /** Both places have the newest record. That can be the end of two changes at once. */
  private forgetOutdated(): void {
    if (!this.outdated) return
    const { space, log, kept } = this.volume
    const { blocks, place } = this.outdated
    for (const block of blocks) space.release(block)
    log.dropBefore(place, kept.segments)
    this.outdated = undefined
  }

  /** For the checks: blocks in use that the tree in memory does not name. */
  ownBlocks(): number[] {
    const { next, outdated, mapBlocks } = this
    return mapBlocks.concat(
      outdated?.blocks ?? [],
      next?.dead.slice(0, next.dead.length - mapBlocks.length) ?? [],
      next?.mapBlocks ?? [],
    )
  }
}
