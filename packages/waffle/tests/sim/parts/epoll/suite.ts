/** One change of an epoll, which may be cut short anywhere. `orders.ts` ends the program before each of its accesses. */
import { join } from "node:path"
import { ThreadProperty, type ThreadSuite } from "../../engine.ts"
import { Ctl } from "../../../../kernel/tables/events.ts"
import { CHANGES, checks } from "../../lock/changes.ts"
import { PartProperty } from "../rules.ts"
import { faults } from "./faults.ts"
import { ACTORS, type EpollPlan, MOST, PARENT, PROGRAM, Trigger, WATCHES } from "./plan.ts"
import { EpollMoment, EpollProperty } from "./rules.ts"

function* smaller(plan: EpollPlan): Generator<EpollPlan> {
  if (plan.ends !== undefined) yield { ...plan, ends: undefined }
  if (plan.ends === undefined && plan.most < MOST) yield { ...plan, most: MOST }
  if (plan.reads) yield { ...plan, reads: false }
  if (plan.isHeard) yield { ...plan, isHeard: false }
  if (plan.hasBytes) yield { ...plan, hasBytes: false, isHeard: false }
  if (plan.now !== Trigger.LEVEL) yield { ...plan, now: Trigger.LEVEL }
  if (plan.old !== Trigger.LEVEL) yield { ...plan, old: Trigger.LEVEL }
}

export const epoll: ThreadSuite<EpollPlan> = {
  name: "epoll",
  program: join(import.meta.dir, "epoll-program.ts"),
  always: Object.values<string>(EpollProperty).concat(
    [PartProperty.TABLES, PartProperty.ALONE, PartProperty.FREE, PartProperty.CALLED],
    Object.values(ThreadProperty),
  ),
  sometimes: Object.values(EpollMoment),
  mutants: faults,
  changes: CHANGES,
  globals: checks,
  actors: ACTORS,
  length: 450,
  limit: 40_000,
  holdups: { seeds: 0, actors: 0, odds: [0], oddsAtRisk: [0], ms: [1] },
  plan(dice) {
    const how = dice.pick([Ctl.ADD, Ctl.DEL, Ctl.MOD, Ctl.MOD])
    const hasBytes = dice.chance(0.7)
    const ends = dice.pick([PROGRAM, PROGRAM, PROGRAM, PARENT, undefined])
    return {
      isChecked: dice.chance(0.5),
      reads: dice.chance(0.2),
      how,
      which: how === Ctl.ADD ? WATCHES : dice.below(WATCHES),
      old: dice.pick([Trigger.LEVEL, Trigger.EDGE]),
      now: dice.pick([Trigger.LEVEL, Trigger.EDGE, Trigger.ONESHOT]),
      hasBytes,
      isHeard: hasBytes && dice.chance(0.7),
      ends,
      most: ends === PARENT ? 1 : dice.pick([1, 2, MOST, MOST]),
    }
  },
  actorsOf: () => ACTORS,
  mortals: ({ ends }) => (ends === undefined ? [] : [ends]),
  smaller: (plan) => Array.from(smaller(plan)),
}
