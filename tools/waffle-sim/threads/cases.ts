import type { Seed } from "../random.ts"
import type { Asides } from "./baton.ts"
import { Policy } from "./control.ts"
import { Dice } from "./dice.ts"
import type { Case, Pause, Schedule } from "./lab.ts"
import type { Holdups, ThreadSuite } from "./suite.ts"

/** The chances of a change of actors before a plain and before an atomic access. */
const [PLAIN_ODDS, ATOMIC_ODDS] = [
  [0, 0.002, 0.02, 0.2],
  [0.02, 0.1, 0.3, 0.6],
] as const
const MOST_POINTS = 6
/** Long enough for others to give up spinning, and to sleep until their time limit. */
const PAUSES_MS = [0.3, 2, 60] as const

const actorsBelow = (count: number): readonly number[] => Array.from({ length: count }, (_, i) => i)

function scheduleOf(dice: Dice, length: number): Schedule {
  if (dice.chance(0.5))
    return {
      policy: Policy.RANDOM,
      plain: dice.pick(PLAIN_ODDS),
      atomic: dice.pick(ATOMIC_ODDS),
    }
  return {
    policy: Policy.PRIORITY,
    points: Array.from({ length: dice.between(1, MOST_POINTS) }, () => dice.between(1, length)),
  }
}
/** At most one for each actor, and in some of the cases none. */
function pausesOf(dice: Dice, actors: number, steps: number): readonly Pause[] {
  if (dice.chance(0.4)) return []
  return dice
    .some(actorsBelow(actors), 0.4)
    .map((actor) => [actor, dice.between(1, steps), dice.pick(PAUSES_MS)])
}
/** One that is not among them goes on while the others stand still. */
function asidesOf(dice: Dice, actors: number, holdups: Holdups): Asides | undefined {
  if (!dice.chance(holdups.seeds)) return undefined
  return {
    odds: dice.pick(holdups.odds),
    oddsAtRisk: dice.pick(holdups.oddsAtRisk),
    ms: holdups.ms,
    who: dice.some(actorsBelow(actors), holdups.actors),
  }
}

/** `one` with another plan, and all that follows from it. Nobody ends who may not end by itself any more. */
export function withPlan<Plan>(
  suite: ThreadSuite<Plan>,
  one: Omit<Case<Plan>, "plan" | "actors" | "globals">,
  plan: Plan,
): Case<Plan> {
  const mortals = suite.mortals?.(plan) ?? []
  const deaths = one.deaths.filter(([actor]) => mortals.includes(actor))
  const globals = suite.globals?.valuesFor(plan) ?? {}
  return { ...one, plan, deaths, actors: suite.actorsOf(plan), globals }
}
/** The case of a seed is the same on every machine, and does not depend on other seeds. */
export function caseOf<Plan>(suite: ThreadSuite<Plan>, seed: Seed): Case<Plan> {
  const { length, limit, stepMs, holdups } = suite
  const dice = new Dice(seed)
  const plan = suite.plan(dice)
  const actors = suite.actorsOf(plan)
  const stepsEach = Math.ceil(length / actors)
  const mortals = suite.mortals?.(plan) ?? []
  const one = {
    seed: dice.int32(),
    schedule: scheduleOf(dice, length),
    deaths: mortals.map((actor) => [actor, dice.between(1, stepsEach)] as const),
    pauses: pausesOf(dice, actors, stepsEach),
    asides: asidesOf(dice, actors, holdups),
    stepMs,
    limit,
  }
  return withPlan(suite, one, plan)
}
