/** Signals that come while a process forks. */
import { join } from "node:path"
import { ThreadProperty, type ThreadSuite } from "../../engine.ts"
import { CHANGES, checks } from "../../lock/changes.ts"
import { PartProperty } from "../rules.ts"
import { ACTORS, type ForkPlan, Treats } from "./plan.ts"
import { ForkMoment, ForkProperty } from "./rules.ts"

const TREATS = [Treats.ENDS, Treats.HANDLES, Treats.HOLDS_BACK, Treats.STOPS] as const
function* smaller(plan: ForkPlan): Generator<ForkPlan> {
  const { rests, after } = plan
  if (after > 0) yield { ...plan, after: after >> 1 }
  if (rests > 0) yield { ...plan, rests: rests >> 1 }
}

export const forkSignals: ThreadSuite<ForkPlan> = {
  name: "fork-signals",
  program: join(import.meta.dir, "fork-program.ts"),
  always: Object.values<string>(ForkProperty).concat(
    Object.values(PartProperty),
    Object.values(ThreadProperty),
  ),
  sometimes: Object.values(ForkMoment),
  mutants: [],
  changes: CHANGES,
  globals: checks,
  actors: ACTORS,
  length: 200,
  limit: 20_000,
  holdups: { seeds: 0, actors: 0, odds: [0], oddsAtRisk: [0], ms: [1] },
  plan: (dice) => ({
    isChecked: dice.chance(0.5),
    treats: dice.pick(TREATS),
    isAlone: dice.chance(0.25),
    isApart: dice.chance(0.25),
    goesOn: dice.chance(0.5),
    rests: dice.pick([0, 0, 10, 40]),
    after: dice.below(150),
  }),
  actorsOf: () => ACTORS,
  smaller: (plan) => Array.from(smaller(plan)),
}
const PLAN = {
  isChecked: false,
  treats: Treats.ENDS,
  isAlone: false,
  isApart: false,
  goesOn: false,
  rests: 0,
  after: 0,
} as const
export const PLANS: readonly [ForkPlan, ...ForkPlan[]] = [
  { ...PLAN, isAlone: true },
  ...TREATS.map((treats) => ({ ...PLAN, treats })),
  ...TREATS.map((treats) => ({ ...PLAN, treats, isApart: true })),
  ...[false, true].map((isApart) => ({ ...PLAN, treats: Treats.STOPS, isApart, goesOn: true })),
]
