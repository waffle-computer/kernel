import { join } from "node:path"
import { WaitFor } from "../../../../kernel/tables/process.ts"
import { type Dice, ThreadProperty, type ThreadSuite } from "../../engine.ts"
import { CHANGES, checks } from "../../lock/changes.ts"
import { PartProperty } from "../rules.ts"
import { faults } from "./faults.ts"
import { actorsOf, CHILD, type Family, How, MOST, News, Orphan } from "./plan.ts"
import { FamilyProperty, Moment } from "./properties.ts"

const HALF = 0.5
const LAST_CODE = 255
const ways = [How.EXIT, How.SIGNAL, How.GROUP, How.STOP, How.THREAD, How.LOST] as const
function planOf(dice: Dice): Family {
  const how = dice.pick(ways)
  const count = dice.between(1, MOST)
  return {
    isChecked: dice.chance(HALF),
    codes: Array.from({ length: count }, () => dice.between(1, LAST_CODE)),
    how,
    news: dice.pick([News.DEFAULT, News.HANDLE, News.BLOCK, News.IGNORE]),
    which: dice.pick([WaitFor.Any, WaitFor.Pid, WaitFor.Group]),
    poll: dice.chance(HALF),
    sigwait: how === How.THREAD && dice.chance(HALF),
    putsOff: how === How.THREAD && dice.chance(HALF),
    orphan:
      how !== How.THREAD && how !== How.GROUP && dice.chance(HALF) ? Orphan.LIVE : Orphan.NONE,
    before: dice.pick([0, 0, 20, 200]),
    delay: dice.pick([0, 0, 5, 40]),
  }
}

function* smaller(plan: Family): Generator<Family> {
  if (plan.delay) yield { ...plan, delay: 0 }
  if (plan.before) yield { ...plan, before: 0 }
  if (plan.sigwait) yield { ...plan, sigwait: false }
  if (plan.putsOff) yield { ...plan, putsOff: false }
  if (plan.orphan !== Orphan.NONE) yield { ...plan, orphan: Orphan.NONE }
  if (plan.poll) yield { ...plan, poll: false }
  if (plan.codes.length > 1) yield { ...plan, codes: plan.codes.slice(0, -1) }
  if (plan.news !== News.DEFAULT) yield { ...plan, news: News.DEFAULT }
  if (plan.how !== How.EXIT) yield { ...plan, how: How.EXIT }
}

export const families: ThreadSuite<Family> = {
  name: "families",
  program: join(import.meta.dir, "families-program.ts"),
  always: Object.values<string>(FamilyProperty).concat(
    Object.values(PartProperty),
    Object.values(ThreadProperty),
  ),
  sometimes: Object.values(Moment),
  mutants: faults,
  changes: CHANGES,
  globals: checks,
  actors: CHILD + MOST + 2,
  length: 1200,
  limit: 100_000,
  holdups: { seeds: 0, actors: 0, odds: [0], oddsAtRisk: [0], ms: [1] },
  plan: planOf,
  actorsOf,
  mortals: ({ how }) => (how === How.LOST ? [CHILD] : []),
  smaller: (plan) => Array.from(smaller(plan)),
}
