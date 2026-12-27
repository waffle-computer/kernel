/** A call whose Worker ends at each of its steps, and somebody else then looks after what it has left. */
import type { Kept, Side } from "./side.ts"

/** The number of the stop before the first step. */
const NOT_BEGUN = -1
/** So many stops come from one run of the call. A new Worker for each would take longer than all the rest. */
const AT_ONCE = 32

/** What a Worker leaves that ends there. */
interface Stop {
  readonly step: number
  readonly left: Kept
}
/**
 * Makes the whole call, and keeps in `room` how everything was at its steps from `first` on. A Worker that ends leaves it so. Many
 * steps only read, and what they leave is what the one before has left, so those are passed over. The last stop is after the call.
 */
async function keepSteps(
  side: Side,
  first: number,
  room: Kept[],
): Promise<{ stops: readonly Stop[]; steps: number }> {
  const stops: Stop[] = []
  let steps = 0
  const keep = (): void => {
    const step = steps++
    const { length } = stops
    if (step < first || length === AT_ONCE) return
    const last = stops.at(-1)
    if (last && side.isAs(last.left)) return
    const left = side.keep(room[length])
    room[length] = left
    stops.push({ step, left })
  }
  await side.callStepped(keep)
  keep()
  return { stops, steps: steps - 1 }
}
/**
 * Hands over the tables after a stop at each step, as the next Worker finds them once it has the lock. The first ones are those
 * without the call, and the last ones those after all of it. Answers how many steps there are. `look` says whether to go on.
 */
export async function stopEverywhere(side: Side, look: (step: number) => boolean): Promise<number> {
  const before = side.keep()
  await side.mend()
  if (!look(NOT_BEGUN)) return 0
  const room: Kept[] = []
  for (let first = 0; ;) {
    side.putBack(before)
    const { stops, steps } = await keepSteps(side, first, room)
    for (const { step, left } of stops) {
      side.putBack(left)
      await side.mend()
      if (!look(step)) return step
    }
    if (stops.length < AT_ONCE) return steps
    first = stops.at(-1)!.step + 1
  }
}
/** Finds one that is like another. Steps that follow each other mostly leave the same, so the last one that was found comes first. */
export function finder<T>(isAlike: (one: T, two: T) => boolean) {
  let last: T | undefined
  return (one: T, all: readonly T[]): T | undefined => {
    if (last === undefined || !isAlike(one, last)) last = all.find((other) => isAlike(one, other))
    return last
  }
}
