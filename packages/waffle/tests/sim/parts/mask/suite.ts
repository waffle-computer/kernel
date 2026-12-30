/** Signals that a thread holds back. */
import { join } from "node:path"
import { ThreadProperty, type ThreadSuite } from "../../engine.ts"
import { CHANGES, checks } from "../../lock/changes.ts"
import { PartProperty } from "../rules.ts"
import { faults } from "./faults.ts"
import { ACTORS, type MaskPlan } from "./plan.ts"
import { MaskMoment, MaskProperty } from "./rules.ts"

function* smaller(plan: MaskPlan): Generator<MaskPlan> {
  const { rounds, looks, rests, isSecond, isCaught, after } = plan
  if (isSecond) yield { ...plan, isSecond: false }
  if (isCaught) yield { ...plan, isCaught: false }
  if (after > 0) yield { ...plan, after: after >> 1 }
  if (rests > 0) yield { ...plan, rests: rests >> 1 }
  if (rounds > 1) yield { ...plan, rounds: rounds - 1 }
  if (looks > 1) yield { ...plan, looks: looks - 1 }
}

export const mask: ThreadSuite<MaskPlan> = {
  name: "mask",
  program: join(import.meta.dir, "mask-program.ts"),
  always: Object.values<string>(MaskProperty).concat(
    Object.values(PartProperty),
    Object.values(ThreadProperty),
  ),
  sometimes: Object.values(MaskMoment),
  mutants: faults,
  changes: CHANGES,
  globals: checks,
  actors: ACTORS,
  length: 200,
  limit: 20_000,
  holdups: { seeds: 0, actors: 0, odds: [0], oddsAtRisk: [0], ms: [1] },
  plan: (dice) => ({
    isChecked: dice.chance(0.5),
    rounds: dice.between(1, 4),
    looks: dice.between(1, 8),
    rests: dice.pick([0, 0, 10, 40]),
    isSecond: dice.chance(0.5),
    isCaught: dice.chance(0.5),
    after: dice.below(150),
  }),
  actorsOf: () => ACTORS,
  smaller: (plan) => Array.from(smaller(plan)),
}
