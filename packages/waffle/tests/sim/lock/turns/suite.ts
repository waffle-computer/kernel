/** Repeated writes compete with waiting Workers and page calls while Workers stop or lose their turn to run. */
import { join } from "node:path"
import { type Dice, ThreadProperty, type ThreadSuite } from "../../engine.ts"
import { CHANGES, checks } from "../changes.ts"
import { LockProperty } from "../properties.ts"
import { faults } from "./faults.ts"
import { Call, type PageCall, pageOf, type TurnsPlan } from "./plan.ts"
import { Moment, TurnProperty } from "./properties.ts"

/** How long the page can be busy before retrying a call. */
const BUSY_MS = [2, 5, 15, 60] as const
const [MOST_WRITERS, MOST_WAITERS, MOST_CALLS] = [2, 3, 3] as const
const CALLS = [
  Call.CHANGE,
  Call.CHANGE,
  Call.FILE,
  Call.THROWS,
  Call.POINTLESS,
  Call.LOOKS,
] as const
/** Some give up before they have looked twice, and some never do. */
const LIMITS_MS = [undefined, undefined, 0, 0.05, 0.5, 5] as const

const callOf = (dice: Dice): PageCall => {
  const what = dice.pick(CALLS)
  const limitMs = dice.pick(LIMITS_MS)
  return what === Call.CHANGE && limitMs !== undefined ? { what, limitMs } : { what }
}
function planOf(dice: Dice): TurnsPlan {
  const writers = dice.pick([1, 1, MOST_WRITERS])
  const waiters = dice.between(0, MOST_WAITERS)
  const anyone = (): number => dice.below(writers + waiters)
  const end = { who: anyone(), isTold: dice.chance(0.6), afterMs: dice.pick([0, 1, 2, 5]) }
  const calls = dice.between(waiters === 0 ? 1 : 0, MOST_CALLS)
  return {
    isChecked: dice.chance(0.5),
    writers,
    waiters,
    steps: dice.between(2, 10),
    times: dice.between(1, 4),
    rests: dice.pick([0, 0, 10, 100]),
    inside: dice.pick([0, 3, 20]),
    calls: Array.from({ length: calls }, () => callOf(dice)),
    rounds: dice.between(1, 4),
    ...(dice.chance(0.4) && { busy: { asks: dice.between(1, 4), ms: dice.pick(BUSY_MS) } }),
    ...(dice.chance(0.5) && { end }),
    ...(dice.chance(0.4) && { lost: anyone() }),
  }
}
/** Without the last waiter or writer, if nothing else is planned for that one. */
function withoutLast(plan: TurnsPlan): readonly TurnsPlan[] {
  const { writers, waiters, end, lost } = plan
  const last = pageOf(plan) - 1
  if (end?.who === last || lost === last) return []
  if (waiters > 0) return [{ ...plan, waiters: waiters - 1 }]
  return writers > 1 ? [{ ...plan, writers: writers - 1 }] : []
}
function smaller(plan: TurnsPlan): readonly TurnsPlan[] {
  const { steps, times, rests, inside, calls, rounds, busy, end, lost } = plan
  const plans: TurnsPlan[] = []
  if (end) plans.push({ ...plan, end: undefined })
  if (lost !== undefined) plans.push({ ...plan, lost: undefined })
  plans.push(...withoutLast(plan))
  plans.push(...calls.map((_, i) => ({ ...plan, calls: calls.toSpliced(i, 1) })))
  if (rounds > 1) plans.push({ ...plan, rounds: rounds - 1 })
  if (times > 1) plans.push({ ...plan, times: times - 1 })
  if (steps > 1) plans.push({ ...plan, steps: steps - 1 })
  if (rests > 0) plans.push({ ...plan, rests: 0 })
  if (inside > 0) plans.push({ ...plan, inside: 0 })
  if (busy) plans.push({ ...plan, busy: undefined })
  return plans
}

export const lockTurns: ThreadSuite<TurnsPlan> = {
  name: "lock-turns",
  program: join(import.meta.dir, "turns-program.ts"),
  always: Object.values<string>(LockProperty).concat(
    Object.values(TurnProperty),
    Object.values(ThreadProperty),
  ),
  // The retired writer's last acquisition is checked by a scripted handoff on both cores.
  sometimes: Object.values(Moment),
  mutants: faults,
  changes: CHANGES,
  globals: checks,
  actors: MOST_WRITERS + MOST_WAITERS + 1,
  length: 1_200,
  // Whoever takes the lock from an ended Worker looks at all open files, and so does its burial. That is 65,560 steps for one seed.
  limit: 100_000,
  holdups: {
    seeds: 0.6,
    actors: 0.5,
    odds: [0, 0.02, 0.1],
    oddsAtRisk: [0.1, 0.4],
    ms: [0.02, 0.5, 5, 60],
  },
  plan: planOf,
  actorsOf: (plan) => pageOf(plan) + 1,
  mortals: ({ lost }) => (lost === undefined ? [] : [lost]),
  smaller,
}
