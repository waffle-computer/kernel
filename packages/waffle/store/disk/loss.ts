import type { DiskFile } from "./disk-file.ts"
import { contentsLeft } from "./index.ts"
import { PAGE, TIME_WORDS } from "../../kernel/core.ts"
import { R } from "./root.ts"
import { type Later, laterGroups, type LogId, type LogPlace } from "./segment-log.ts"
import { SEGMENT_BLOCKS, type Space } from "./space.ts"

/**
 * What a mount says when commits are missing in the middle of the log. A disk that keeps the order of flushes never
 * does that, but Safari and Firefox on Apple's systems do not promise it for a power cut.
 *
 * The volume then goes on from the last commit before the gap. The ones after it stay in the file until a person has
 * decided: their log and their contents count as in use, and the root record says where they are.
 */
export interface Loss {
  /** Behind this place in the log something is missing. */
  readonly place: LogPlace
  /** The highest group that anything in the file told of. */
  readonly seen: number
  /** Everything that was changed until then is there. 0 when nobody knows of such a time. Changes after that can be missing. */
  readonly since: Int32Array
  readonly later: Later
}

/** No root record is left of the first commits of a volume, so nothing can say what they were. The log begins at `place`. */
export const lostAll = (place: LogPlace): Loss => ({
  place,
  seen: 0,
  since: new Int32Array(TIME_WORDS),
  later: { groups: [], segments: new Set(), seen: 0 },
})

/** A loss that an earlier mount has found and nobody has seen yet. */
export function lossIn(file: DiskFile, id: LogId, root: Int32Array): Loss | undefined {
  const block = root[R.LOST_BLOCK]!
  if (block === 0) return undefined
  const place = {
    segment: Math.floor(block / SEGMENT_BLOCKS),
    at: (block % SEGMENT_BLOCKS) * PAGE,
    group: root[R.LOST_AFTER]!,
    sum: 0,
  }
  const seen = root[R.LOST_SEEN]!
  return {
    place,
    seen,
    since: root.slice(R.LOST_SINCE, R.LOST_SINCE + TIME_WORDS),
    later: laterGroups(file, id, place, seen),
  }
}

/** Make the root record tell of this loss, or of none. Which commits no mount may count stays in it for good. */
export function writeLoss(root: Int32Array, loss: Loss | undefined): void {
  root[R.LOST_BLOCK] = 0
  root.fill(0, R.LOST_SINCE, R.LOST_SINCE + TIME_WORDS)
  if (!loss) return
  root.set(
    [loss.place.segment * SEGMENT_BLOCKS + loss.place.at / PAGE, loss.place.group, loss.seen],
    R.LOST_BLOCK,
  )
  root.set(loss.since, R.LOST_SINCE)
}

/** What the commits after a gap have in use. */
export class Kept {
  readonly segments = new Set<number>()
  private readonly blocks = new Set<number>()
  constructor(
    private readonly space: Space,
    later: Later | undefined,
    log: readonly number[],
  ) {
    if (!later) return
    for (const segment of later.segments)
      if (log.includes(segment) || space.keepLog(segment)) this.segments.add(segment)
    for (const { block, sums } of contentsLeft(later.groups.map(({ words }) => words))) {
      for (let i = 0; i < sums.length; i++) this.keep(block + i)
    }
  }
  private keep(block: number): void {
    // When one more commit is missing among them, two files can name the same block.
    if (!this.blocks.has(block) && this.space.keep(block)) this.blocks.add(block)
  }
  /** Blocks that nothing else has. */
  get own(): number[] {
    return Array.from(this.blocks).filter((block) => !this.space.isShared(block))
  }

  /** Nobody wants them any more. Segments that are also in `log` go away with it. */
  drop(log: readonly number[]): void {
    for (const segment of this.segments) if (!log.includes(segment)) this.space.freeSegment(segment)
    for (const block of this.blocks) this.space.release(block)
    this.blocks.clear()
    this.segments.clear()
  }
}
