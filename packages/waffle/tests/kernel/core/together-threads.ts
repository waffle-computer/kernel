/** Random programs that start threads until the table is full, or their process has as many as it may, for `together.ts`. */
import { Errno, THREAD_OVER } from "../../../kernel/tables/layout.ts"
import type { PartResult } from "../../../../../lab/combined/core/parts.ts"
import { stopClocks } from "../hosts/clocks.ts"
import type { Dice } from "./dice.ts"
import { still } from "./still-clock.ts"
import {
  type Builds,
  type Habits,
  type Side,
  type Step,
  stepOf,
  type Subject,
  together,
} from "./together.ts"

/** How often the kernel had room, and how often it had none. */
interface Starts {
  made: number
  refused: number
}
const count = (starts: Starts, number: number): number => {
  if (number >= 0) starts.made++
  if (number === -Errno.AGAIN) starts.refused++
  return number
}
const habitsOf = (seed: number): Habits => ({
  hasThreads: true,
  hasHandlers: seed % 4 < 2,
  watches: seed % 3 === 0,
  talks: false,
  isDurable: false,
})

function subjectWith(starts: Starts): Subject {
  const choose = (dice: Dice, side: Side, slot: number, index: number): Step => {
    const isThread = side.workers[0]!.kernel.homeOf(slot) !== slot
    const choice = dice.below(20)
    if (choice < 8 && slot !== 0)
      return { text: "start a thread", run: (at) => count(starts, at.startThread(slot)) }
    if (choice < 12)
      return { text: "take a thread", run: (at) => at.take(at.runners.get(slot)!.worker) }
    if (choice < 14 && isThread)
      return { text: "end a thread", run: (at) => at.end(slot, THREAD_OVER) }
    return stepOf(dice, side, slot, index)
  }
  return { recorded: [], habitsOf, choose }
}

/** Who has waited longest in the queue is the next, so a start has to come at the same moment in both builds. */
function stopQueue(): () => void {
  const { now } = still
  stopClocks()
  return () => void (still.now = now)
}

/** Two builds run the same programs. They prove nothing about a full table unless there was one, and room again after it. */
export async function manyThreads(
  first: number,
  seeds: number,
  steps: number,
  builds: Builds,
  tells = false,
): Promise<PartResult> {
  const starts: Starts = { made: 0, refused: 0 }
  const goOn = stopQueue()
  const { text, bad } = await together(
    first,
    seeds,
    steps,
    builds,
    tells,
    subjectWith(starts),
  ).finally(goOn)
  const never = Object.entries(starts).filter(([, times]) => times === 0)
  return {
    text: `threads: ${starts.made} made, ${starts.refused} refused. ${text}`,
    bad: bad.concat(never.map(([what]) => `no thread was ${what}`)),
  }
}
