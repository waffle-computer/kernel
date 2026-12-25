/** The calls that programs make most, by several Workers of which one is ended. */
import { join } from "node:path"
import { ThreadProperty, type ThreadSuite } from "../../engine.ts"
import { CHANGES, checks } from "../../lock/changes.ts"
import { FROM_STOPPED, LockProperty } from "../../lock/properties.ts"
import { PartProperty } from "../rules.ts"
import { faults } from "./faults.ts"
import type { FastPlan } from "./plan.ts"
import { BY_ITSELF, FastProperty, HEARD } from "./rules.ts"

const [FEWEST, MOST] = [2, 4] as const

function* smaller(plan: FastPlan): Generator<FastPlan> {
  const { workers, times, after } = plan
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
  sometimes: [FROM_STOPPED, HEARD, BY_ITSELF],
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
  plan: (dice) => ({
    isChecked: dice.chance(0.5),
    workers: dice.between(FEWEST, MOST),
    times: dice.between(1, 4),
    after: dice.below(120),
  }),
  actorsOf: ({ workers }) => workers + 1,
  smaller: (plan) => Array.from(smaller(plan)),
}
