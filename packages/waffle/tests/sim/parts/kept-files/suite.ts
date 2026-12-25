/** Two threads of a process at one descriptor, with short calls and with those that wait for the other side several times. */
import { join } from "node:path"
import { type Dice, ThreadProperty, type ThreadSuite } from "../../engine.ts"
import { CHANGES, checks } from "../../lock/changes.ts"
import { PartProperty } from "../rules.ts"
import { faults } from "./faults.ts"
import { ACTORS, type KeptPlan, type Move, Place } from "./plan.ts"
import { KeptMoment, KeptProperty } from "./rules.ts"

/** Small ones go in as a whole. The others take several steps, because a small ring has 4,096 bytes. */
const SIZES = [1, 100, 3000, 5000, 8000] as const
const FAR = [0, 1, 3000, 8000, 12_000] as const
const RESTS_MS = [0, 0, 0.05, 0.5, 2] as const
const [MOST_CALLS, MOST_MOVES] = [4, 2] as const

const list = <T>(count: number, one: () => T): T[] => Array.from({ length: count }, one)

function* smaller(plan: KeptPlan): Generator<KeptPlan> {
  const { calls, moves, exits, far, farAfterMs } = plan
  if (farAfterMs > 0) yield { ...plan, farAfterMs: 0 }
  if (exits.some(Boolean)) yield { ...plan, exits: [false, false] }
  if (calls.length > 1)
    for (const i of calls.keys()) yield { ...plan, calls: calls.toSpliced(i, 1) }
  for (const [i, move] of moves.entries()) {
    yield { ...plan, moves: moves.toSpliced(i, 1) }
    if (move.afterMs > 0) yield { ...plan, moves: moves.with(i, { ...move, afterMs: 0 }) }
  }
  if (far[1] > 0) yield { ...plan, far: [far[0], 0] }
}

const moveOf = (dice: Dice): Move => ({
  to: dice.pick([Place.SECOND, Place.NOWHERE]),
  afterMs: dice.pick(RESTS_MS),
})
const planOf = (dice: Dice): KeptPlan => ({
  isChecked: dice.chance(0.5),
  reads: dice.chance(0.5),
  calls: list(dice.between(1, MOST_CALLS), () => dice.pick(SIZES)),
  moves: list(dice.between(1, MOST_MOVES), () => moveOf(dice)),
  exits: [dice.chance(0.3), dice.chance(0.3)],
  far: [dice.pick(FAR), dice.pick(FAR)],
  farAfterMs: dice.pick(RESTS_MS),
})

export const keptFiles: ThreadSuite<KeptPlan> = {
  name: "kept-files",
  program: join(import.meta.dir, "kept-files-program.ts"),
  always: Object.values<string>(KeptProperty).concat(
    Object.values(PartProperty),
    Object.values(ThreadProperty),
  ),
  sometimes: Object.values(KeptMoment),
  mutants: faults,
  changes: CHANGES,
  globals: checks,
  actors: ACTORS,
  length: 1500,
  limit: 100_000,
  holdups: { seeds: 0, actors: 0, odds: [0], oddsAtRisk: [0], ms: [1] },
  plan: planOf,
  actorsOf: () => ACTORS,
  mortals: () => [],
  smaller: (plan) => Array.from(smaller(plan)),
}
