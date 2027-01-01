/** Which times a file may have after a change, by what the clock said. */
import type { Facts } from "./volume-program.ts"

export const NS_PER_MS = 1_000_000n
/**
 * So many changes are more than one call makes, each a nanosecond later than the one before. A long file that goes away takes several. With
 * the right core no call of a search came further than 2.
 */
const TOO_MANY_CHANGES = 100n
/** The core compares a clock with the latest change without these bits, which are about 4.3 s. */
const CLOCK_STEP_BITS = 32n
/** Whether a clock is so far behind a change that the core takes it for one that was put back. */
const isPutBack = (clock: bigint, last: bigint): boolean =>
  (last >> CLOCK_STEP_BITS) - (clock >> CLOCK_STEP_BITS) > 1n
/**
 * What programs hear of a change at this time. After the clock was put back it is the clock's own time, and else the one that no other
 * change has. A clock that is behind has made that one a nanosecond later than the change before.
 */
const shownTime = (changed: bigint, clock: bigint): bigint =>
  isPutBack(clock, changed - 1n) ? clock : changed

/** What was known when a call began. */
export interface Before {
  /** What the clock said, in nanoseconds. */
  readonly clock: bigint
  /** The time of the latest change. */
  readonly newest: bigint
  /** The volume has said that, so nothing changed after it. */
  readonly isSaid: boolean
}
/** What a call has done to one file or directory. */
export const Touch = {
  /** Another name, one less or another mode. */
  ATTRIBUTES: "attributes",
  CONTENTS: "contents",
  /** Those in a directory. */
  NAMES: "names",
} as const
export type Touch = (typeof Touch)[keyof typeof Touch]

export const timesOf = ({ changed, modified, contents, accessed }: Facts): string =>
  `${changed} ${modified} ${contents} ${accessed}`
const isLater = (changed: bigint, { clock, newest, isSaid }: Before): boolean => {
  const least = newest > clock ? newest : clock
  const isSoon = !isSaid || changed - least < TOO_MANY_CHANGES
  return changed > newest && changed >= clock && isSoon
}
/** Those that only a change of the contents renews. Nothing here sets the time of the last read. */
const hasSameContents = (old: Facts, now: Facts): boolean =>
  old.modified === now.modified && old.contents === now.contents && old.accessed === now.accessed

/** Whether a file with the times `old` can have these after some change that the volume has not told of. */
export const canFollow = (now: Facts, old: Facts, hasNewContents: boolean): boolean =>
  now.changed > old.changed && (hasNewContents || hasSameContents(old, now))

/** What is wrong with the times of a file that the call has touched. `old`: what the volume said of it before, unless it is new. */
export function wrongAfter(
  touch: Touch,
  old: Facts | undefined,
  now: Facts,
  before: Before,
): string | undefined {
  const { changed, modified, contents, accessed } = now
  if (!isLater(changed, before))
    return `changed at ${changed}, and something else at ${before.newest} before that`
  if (touch === Touch.ATTRIBUTES) {
    if (!old || hasSameContents(old, now)) return undefined
    return `has the contents that it had, and had the times ${timesOf(old)}, and now ${timesOf(now)}`
  }
  const shown = shownTime(changed, before.clock)
  // A directory has no version of its contents.
  const version = touch === Touch.NAMES ? 0n : changed
  const isRight = modified === shown && contents === version
  if (isRight && accessed === (old?.accessed ?? shown)) return undefined
  return `has new contents since ${changed}, and the times ${timesOf(now)}`
}
