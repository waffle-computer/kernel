import type { Medium } from "./medium.ts"
import type { Past, Session } from "./tab.ts"

/** What some blocks had. */
export interface Blocks {
  readonly blocks: readonly number[]
  readonly bytes: readonly Uint8Array[]
}
export const blocksOf = (medium: Medium, blocks: readonly number[]): Blocks => ({
  blocks,
  bytes: medium.bytesIn(blocks),
})
export const haveStayed = (medium: Medium, { blocks, bytes }: Blocks): boolean =>
  medium.bytesIn(blocks).every((now, index) => Buffer.compare(now, bytes[index]!) === 0)

/** A commit that a mount has left out. Its blocks, and the one of the root record that says that it counts. */
interface Commit extends Blocks {
  /** Everything with that commit, and the state that it made. */
  readonly past: Past
  readonly version: number
}
/**
 * A mount has left out the last commit, because the device did not give it the root record that says that this one counts. Until an
 * `fsync` answers 0, a power cut can take away everything that was written after that.
 */
export interface LeftOut {
  /** Since when changes are missing, as the page has heard. A later mount can find that too. */
  readonly told: number
  /** As long as the disk still has both of its parts, a mount finds the commit again. Nothing once the present history has it. */
  readonly commit?: Commit | undefined
}

/** The log of a commit that a mount has left out because contents of it are missing. */
export interface Rejected extends Blocks {
  /** Everything with that commit. */
  readonly past: Past
}
/** Whether an earlier mount has left out this same log. Nothing that was written since then has got to its place on the disk. */
export const isStillThere = (medium: Medium, { blocks }: Blocks, earlier: Blocks): boolean =>
  blocks.join() === earlier.blocks.join() && haveStayed(medium, earlier)
/** What a mount may show that can't see that contents of the last commit are missing. One before it may have left that commit out. */
export function pastWithRejected(medium: Medium, { past, rejected }: Session): Past {
  if (!rejected || !haveStayed(medium, rejected)) return past
  const whole = rejected.past.fork()
  whole.lostSince = past.lostSince
  whole.seenSince = past.seenSince
  whole.gapAt = past.gapAt
  return whole
}

/** What a mount that can read all of this disk may show. */
export function pastOn(medium: Medium, { past, leftOut }: Session): Past {
  const commit = leftOut?.commit
  if (!commit) return past
  return haveStayed(medium, commit) ? commit.past : past
}

/** The same once a tab goes on with `past`. */
export function leftOutOf(past: Past, leftOut: LeftOut | undefined): LeftOut | undefined {
  const commit = leftOut?.commit
  if (!commit || past.sharedWith(commit.past) <= commit.version) return leftOut
  return { told: leftOut.told }
}
