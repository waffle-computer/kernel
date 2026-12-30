/** The calls that programs make most, by several Workers of which one is ended. */
import { join } from "node:path"
import { type Dice, ThreadProperty, type ThreadSuite } from "../../engine.ts"
import { CHANGES, checks } from "../../lock/changes.ts"
import { FROM_STOPPED, LockProperty } from "../../lock/properties.ts"
import { PartProperty } from "../rules.ts"
import { faults } from "./faults.ts"
import type { Cut, FastPlan } from "./plan.ts"
import { BY_ITSELF, FastProperty, HEARD } from "./rules.ts"

const [FEWEST, MOST] = [2, 4] as const

/** The fast calls of a round take about so many accesses. */
const ROUND_STEPS = 60
function cutOf(dice: Dice, workers: number, times: number): Cut {
  const cut = {
    worker: dice.below(workers),
    round: dice.below(times),
    steps: dice.below(ROUND_STEPS),
  }
  return dice.chance(0.3) ? { ...cut, again: dice.below(12) } : cut
}
function planOf(dice: Dice): FastPlan {
  const [workers, times] = [dice.between(FEWEST, MOST), dice.between(1, 4)]
  return {
    isChecked: dice.chance(0.5),
    workers,
    times,
    after: dice.below(120),
    ...(dice.chance(0.3) && { givesUp: true }),
    ...(dice.chance(0.3) && { isMixed: true }),
    ...(dice.chance(0.3) && { cut: cutOf(dice, workers, times) }),
    ...(dice.chance(0.4) && { goesOn: dice.pick([4, 12, 100]) }),
    ...(dice.chance(0.5) && { asks: true }),
  }
}

function* smaller(plan: FastPlan): Generator<FastPlan> {
  const { workers, times, after, givesUp, isMixed, cut, goesOn, asks } = plan
  if (givesUp) yield { ...plan, givesUp: undefined }
  if (isMixed) yield { ...plan, isMixed: undefined }
  if (cut) yield { ...plan, cut: undefined }
  if (goesOn !== undefined) yield { ...plan, goesOn: undefined }
  if (asks) yield { ...plan, asks: undefined }
  if (workers > FEWEST) yield { ...plan, workers: workers - 1 }
  if (times > 1) yield { ...plan, times: times - 1 }
  if (after > 0) yield { ...plan, after: 0 }
  if (after > 1) yield { ...plan, after: after >> 1 }
}

export const fastCalls: ThreadSuite<FastPlan> = {
  name: "fast-calls",
  program: join(import.meta.dir, "fast-program.ts"),
  always: Object.values<string>(FastProperty).concat(
    [PartProperty.TABLES, LockProperty.ALONE, LockProperty.FREE, LockProperty.WOKEN],
    Object.values(ThreadProperty),
  ),
  sometimes: [FROM_STOPPED, HEARD, ...Object.values(BY_ITSELF)],
  mutants: faults,
  changes: CHANGES,
  globals: checks,
  actors: MOST + 1,
  length: 400,
  limit: 40_000,
  holdups: {
    seeds: 0.8,
    actors: 0.8,
    odds: [0, 0.02, 0.1],
    oddsAtRisk: [0.1, 0.3, 0.6],
    ms: [0.02, 0.1, 1, 5],
  },
  plan: planOf,
  actorsOf: ({ workers }) => workers + 1,
  smaller: (plan) => Array.from(smaller(plan)),
}
