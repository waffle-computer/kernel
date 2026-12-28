import type { Medium } from "./medium.ts"
import type { Past, Session } from "./tab.ts"

/** A commit that a mount has left out, and where it and the root record are that says that it counts. */
interface Commit {
  /** Everything with that commit, and the state that it made. */
  readonly past: Past
  readonly version: number
  readonly blocks: readonly number[]
  /** What was there. */
  readonly bytes: readonly Uint8Array[]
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

/** What a mount that can read all of this disk may show. */
export function pastOn(medium: Medium, { past, leftOut }: Session): Past {
  const commit = leftOut?.commit
  if (!commit) return past
  const now = medium.bytesIn(commit.blocks)
  const isThere = now.every((bytes, index) => Buffer.compare(bytes, commit.bytes[index]!) === 0)
  return isThere ? commit.past : past
}

/** The same once a tab goes on with `past`. */
export function leftOutOf(past: Past, leftOut: LeftOut | undefined): LeftOut | undefined {
  const commit = leftOut?.commit
  if (!commit || past.sharedWith(commit.past) <= commit.version) return leftOut
  return { told: leftOut.told }
}
