/** A call whose Worker ends at each of its steps, and somebody else then looks after what it has left. */
import type { Kept, Side } from "./side.ts"

/** The number of the stop before the first step. */
const NOT_BEGUN = -1
/** So many stops come from one run of the call. A new Worker for each would take longer than all the rest. */
const AT_ONCE = 32

/**
 * Makes the whole call, and keeps in `room` how everything was at its steps from `first` on. A Worker that ends leaves it so. When
 * there are no more steps, the last one is how it is after the call.
 */
async function keepSteps(
  side: Side,
  first: number,
  room: Kept[],
): Promise<{ count: number; isOver: boolean }> {
  let [step, count] = [0, 0]
  const keep = (): void => {
    room[count] = side.keep(room[count])
    count++
  }
  await side.callStepped(() => {
    if (step >= first && count < AT_ONCE) keep()
    step++
  })
  const isOver = step < first + AT_ONCE
  if (isOver) keep()
  return { count, isOver }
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
  for (let first = 0; ; first += AT_ONCE) {
    side.putBack(before)
    const { count, isOver } = await keepSteps(side, first, room)
    for (let i = 0; i < count; i++) {
      side.putBack(room[i]!)
      await side.mend()
      if (!look(first + i)) return first + i
    }
    if (isOver) return first + count - 1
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
