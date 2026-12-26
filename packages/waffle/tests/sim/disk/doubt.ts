import type { LostBlock, Medium } from "./medium.ts"
import type { Past } from "./tab.ts"
import { msOf } from "./states.ts"

/**
 * An `fsync` that answers 0 says that all of it lasts, also what an owner before has left and no flush has covered. So each
 * block that a failed flush has lost was written again by then. Only when the device does not give such a block any more
 * there is nothing to write. If the mount has found that block in the volume, the page has to hear first that saved changes may
 * be missing. For one that the mount itself has written nothing can be told, and no `fsync` may answer 0.
 */

/** Of each lost block that is decided: whether the page had heard that it may be missing before an `fsync` called it saved. */
export type Called = Map<string, boolean>
const nameOf = ({ block, bytes }: LostBlock): string => `${block} ${Bun.hash(bytes)}`

interface Answered {
  readonly past: Past
  readonly medium: Medium
  readonly called: Called
  /** The state that the mount has found, and the one that was asked about. */
  readonly found: number
  readonly version: number
  /** Since when changes may be missing, as the page has heard before this answer, or nothing. */
  readonly told: number | undefined
}

/** A lost block that is decided just now. If the page knows of it, it may be missing from now on. */
export interface CalledSaved {
  readonly block: number
  readonly isKnown: boolean
}

/**
 * An `fsync` answers 0, or the page hears of a doubt. Whichever comes first decides about a block: what the page hears after a 0
 * comes too late.
 */
export function answered(answer: Answered): readonly CalledSaved[] {
  const { past, medium, called, version } = answer
  const asked = past.stateAt(version)
  const covered = medium.lost.filter((lost) => !called.has(nameOf(lost)) && asked.uses(lost))
  return covered.map((lost) => {
    const isKnown = isNamed(answer, lost)
    called.set(nameOf(lost), isKnown)
    // Later states have it too, until somebody writes over it.
    for (let later = version; isKnown && later <= past.latest; later++)
      past.stateAt(later).doubt(lost)
    return { block: lost.block, isKnown }
  })
}

/** Does what the page has heard speak of this block? */
function isNamed({ past, found, version, told }: Answered, lost: LostBlock): boolean {
  if (told === undefined) return false
  let first = version
  while (first > 0 && past.stateAt(first - 1).uses(lost)) first -= 1
  // With the time of an older change the page hears of another commit.
  return first <= found && told >= msOf(past.stateAt(Math.max(0, first - 1)).changedAt)
}
