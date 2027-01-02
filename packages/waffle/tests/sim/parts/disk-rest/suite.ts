import { join } from "node:path"
import { type Dice, type Recipe, ThreadProperty } from "../../engine.ts"
import { kernelFile } from "../../disk/sources.ts"
import { change, CHANGES, checks } from "../../lock/changes.ts"
import { PartProperty } from "../rules.ts"
import { Act, actorOf, actorsOf, MOST_WRITERS, type RestPlan, type Writer } from "./plan.ts"
import { RestExtra, RestMoment, RestProperty } from "./properties.ts"

const FLEETING = [Act.WRITE_NAMELESS, Act.WRITE_NAMELESS, Act.SYNC] as const
const LASTING = [Act.WRITE, Act.WRITE, Act.CHMOD, Act.REMOVE] as const
const MOST_ACTS = 3
const [NOT_LASTING, MORTAL, IN_LINE, LEAVES] = [0.4, 0.5, 0.3, 0.4] as const
const WAITS_MS = [0, 0, 0.1, 0.5, 2] as const
const HEARS_MS = [0, 0, 0.2, 5] as const

const writerOf = (dice: Dice): Writer => ({
  acts: Array.from({ length: dice.between(1, MOST_ACTS) }, () =>
    dice.pick(dice.chance(NOT_LASTING) ? FLEETING : LASTING),
  ),
  afterMs: dice.pick(WAITS_MS),
})
function planOf(dice: Dice): RestPlan {
  const writers = Array.from({ length: dice.between(1, MOST_WRITERS) }, () => writerOf(dice))
  return {
    isChecked: dice.chance(0.5),
    writers,
    ends: Array.from(writers.keys()).filter(() => dice.chance(MORTAL)),
    hearsAfterMs: dice.pick(HEARS_MS),
    ...(dice.chance(IN_LINE) && { wantsAfterMs: dice.pick(WAITS_MS) }),
    ...(dice.chance(LEAVES) && { leavesAfterMs: dice.pick(WAITS_MS) }),
  }
}
function* smaller(plan: RestPlan): Generator<RestPlan> {
  const { writers, ends } = plan
  if (plan.wantsAfterMs !== undefined) yield { ...plan, wantsAfterMs: undefined }
  if (plan.leavesAfterMs !== undefined) yield { ...plan, leavesAfterMs: undefined }
  if (plan.hearsAfterMs > 0) yield { ...plan, hearsAfterMs: 0 }
  for (const i of ends.keys()) yield { ...plan, ends: ends.toSpliced(i, 1) }
  // The others keep their places.
  if (writers.length > 1 && !ends.includes(writers.length - 1))
    yield { ...plan, writers: writers.slice(0, -1) }
  for (const [i, writer] of writers.entries()) {
    const { acts, afterMs } = writer
    if (afterMs > 0) yield { ...plan, writers: writers.with(i, { acts, afterMs: 0 }) }
    if (acts.length === 1) continue
    for (const k of acts.keys())
      yield { ...plan, writers: writers.with(i, { afterMs, acts: acts.toSpliced(k, 1) }) }
  }
}
/** The disk Worker's loop names them for what it does with an open file. */
const NOT_HERE = { setInterval: null, clearInterval: null } as const
/**
 * The disk Worker and a page that is left ask all rows first whether a mapped file has more than its pages. Nothing is mapped here, and
 * each row takes a microsecond. With all 1024 the programs would be done before the look that they are to disturb.
 */
const fewRowsForMappedFiles = change(
  "few-rows-for-mapped-files",
  kernelFile("tables", "part-rows.ts"),
  "part <= MAX_MEMORY_OBJECTS;",
  "part <= 2;",
)

export const diskRest: Recipe<RestPlan> = {
  name: "disk-rest",
  program: join(import.meta.dir, "disk-rest-program.ts"),
  always: Object.values<string>(RestProperty).concat(
    Object.values(RestExtra),
    PartProperty.ALONE,
    PartProperty.FREE,
    PartProperty.TABLES,
    Object.values(ThreadProperty),
  ),
  sometimes: Object.values(RestMoment),
  changes: CHANGES.concat(fewRowsForMappedFiles),
  globals: {
    names: checks.names.concat(Object.keys(NOT_HERE)),
    valuesFor: (plan) => ({ ...checks.valuesFor(plan), ...NOT_HERE }),
  },
  actors: MOST_WRITERS + 2,
  length: 1500,
  limit: 200_000,
  holdups: { seeds: 0.3, actors: 0.5, odds: [0, 0.02], oddsAtRisk: [0.1], ms: [0.1, 1, 5] },
  plan: planOf,
  actorsOf,
  mortals: ({ ends }) => ends.map(actorOf),
  smaller: (plan) => Array.from(smaller(plan)),
}
