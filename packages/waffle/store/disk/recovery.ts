import { Index } from "./index.ts"
import type { Loss } from "./loss.ts"
import { type Group, type LogPlace, NUMBERS_LEFT_OUT, type Reader } from "./segment-log.ts"
import { Tree } from "./tree.ts"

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
  if (!groups?.length) return next + NUMBERS_LEFT_OUT
  const later = new Index(Tree.inMemory())
  for (const { words } of groups) later.apply(words, { placed: () => {}, freed: () => {} })
  return Math.max(next, later.nextFile) + NUMBERS_LEFT_OUT
}
