import type { DiskFile } from "./disk-file.ts"
import { contentsLeft, Index } from "./index.ts"
import { LAST_FILE, PAGE } from "../../kernel/tables/store.ts"
import { TIME_WORDS } from "../log/records.ts"
import { R } from "./root.ts"
import {
  type Group,
  type Later,
  laterGroups,
  type LogId,
  type LogPlace,
  NUMBERS_LEFT_OUT,
  type Reader,
} from "./segment-log.ts"
import { SEGMENT_BLOCKS, type Space } from "./space.ts"
import { Tree } from "./tree.ts"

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
  /** Time before the first missing change the mount detected, or 0 if unknown. Earlier file contents may be unchecked. */
  readonly since: Int32Array
  readonly later: Later
}

/** When the next slot in this log may be cleared. A gap leaves the old log for rescue. */
export const Clear = {
  ON_REPEAT: "on repeat",
  AFTER_CLAIM: "after claim",
  NEVER: "never",
} as const
export type Clear = (typeof Clear)[keyof typeof Clear]

export interface Recovery {
  readonly clear: Clear
  readonly hasGap: boolean
  /** An unreadable root might lead further unless only contents are missing. */
  readonly isOnlyHurt?: boolean
  /** Highest group the file tells of, including groups beyond a gap. */
  readonly highest: number
  readonly loss: Loss | undefined
  /** Time before the first change in doubt, if the device could not answer. */
  readonly doubt: Int32Array | undefined
  /** For a doubt that only becomes apparent when the last commit is written again. */
  readonly beforeLast: Int32Array
}

interface Start {
  readonly found: Pick<Reader, "later" | "leftOut" | "unsure" | "hasGap" | "isHurt" | "isCut"> & {
    readonly here: LogPlace
  }
  readonly saved: number
  readonly part: number
  readonly seen: number
  readonly known: Loss | undefined
  readonly unreadRoot: boolean
  readonly hasUnread: boolean
  readonly latest: Int32Array
  readonly beforeLast: Int32Array
  readonly nextFile: number
}

/** Decide before /tmp or any new file can take a number a previous mount has shown. */
export function recoveryOf(start: Start): Recovery & { confirm: number; nextFile: number } {
  const { found, known, latest, beforeLast, hasUnread, unreadRoot, saved, seen, part } = start
  const { here, later, leftOut, hasGap } = found
  const { group } = here
  // A torn record can prove that one commit is missing, but not how many.
  const highest = Math.max(saved, later.seen, part > group ? group + 1 : group, seen)
  const doubtSince = hasUnread ? beforeLast : latest
  // After stepping back there is no commit to replay. This is the only check of its predecessor.
  const noReplay = leftOut !== undefined && hasUnread
  const doubt = unreadRoot || found.unsure.length > 0 || noReplay ? doubtSince : undefined
  const common = { highest, beforeLast, doubt, hasGap }

  if (hasGap) {
    const since = found.isHurt ? beforeLast : latest
    const loss =
      known && later.groups.length === 0 ? known : { place: here, seen: highest, since, later }
    return {
      ...common,
      loss,
      isOnlyHurt: !found.isCut,
      clear: Clear.NEVER,
      confirm: 0,
      nextFile: beyond(start.nextFile, loss.later.groups),
    }
  }

  // Even one chunk of an unfinished group proves the previous flush returned.
  const provesSave = leftOut !== undefined || later.seen > group
  const skipped = leftOut && [leftOut]
  return {
    ...common,
    loss: known,
    clear: provesSave || unreadRoot ? Clear.AFTER_CLAIM : Clear.ON_REPEAT,
    confirm: provesSave ? group : 0,
    nextFile: skipped || doubt ? beyond(start.nextFile, skipped) : start.nextFile,
  }
}

/** Reserve the known numbers and leave room for files from commits that are missing altogether. */
function beyond(next: number, groups?: readonly Group[]): number {
  if (groups?.length) {
    const later = new Index(Tree.inMemory())
    for (const { words } of groups) later.apply(words, { placed: () => {}, freed: () => {} })
    next = Math.max(next, later.nextFile)
  }
  // Both the root record and the shared tables have one signed word for the next number.
  return Math.min(LAST_FILE + 1, next + NUMBERS_LEFT_OUT)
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
