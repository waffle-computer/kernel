/** Files that the page has open while a program changes them and ends anywhere. */
import { join } from "node:path"
import { type Dice, type Recipe, ThreadProperty } from "../../engine.ts"
import { kernelFile } from "../../disk/sources.ts"
import { change, CHANGES, checks } from "../../lock/changes.ts"
import { PartProperty } from "../rules.ts"
import {
  ALSO,
  Does,
  KEPT,
  LATE,
  NEW,
  type OpenFilesPlan,
  OTHER,
  pageOf,
  PATHS,
  type Step,
} from "./plan.ts"
import { OpenFilesMoment, OpenFilesProperty } from "./rules.ts"

const MOST_PROGRAMS = 2
const [MOST_CHANGES, DEATH, CLOSES] = [3, 0.6, 0.5] as const
const REAPS = 0.15
const KEEPS = [0, 1, 2, 2] as const
const NAMES = [KEPT, OTHER, NEW, LATE] as const
const AT_OPEN = [
  Does.WRITE,
  Does.CUT,
  Does.EMPTY,
  Does.CLOSE,
  Does.EXTEND,
  Does.CHMOD,
  Does.TIMES,
] as const
const LINKS = 0.15

/** The simulator has no iterator for shared memory. This copies the same bytes first. */
const copiesText = change(
  "text-of-a-look-is-copied-first",
  kernelFile("core", "facts-in-rust.ts"),
  "...this.area.subarray(at, at + bytes)",
  "...this.area.slice(at, at + bytes)",
)
/** What it does with one name. Each opens the file first, because an earlier step may have taken the name away. */
function changeOf(dice: Dice): readonly Step[] {
  const path = dice.pick(NAMES)
  // Nobody can open this one before it has its contents, and here nobody waits for them.
  if (dice.chance(REAPS)) return [{ does: Does.REAP }]
  if (dice.chance(LINKS)) return [{ does: Does.LINK, path, to: ALSO }]
  const open: readonly Step[] = path === LATE ? [] : [{ does: Does.OPEN, path }]
  if (path !== LATE && dice.chance(0.5)) return open.concat({ does: dice.pick(AT_OPEN) })
  if (path === LATE || dice.chance(0.5)) return open.concat({ does: Does.UNLINK, path })
  const to = dice.pick(PATHS.filter((name) => name !== path))
  return open.concat({ does: Does.RENAME, path, to })
}
function stepsOf(dice: Dice): readonly Step[] {
  const list = Array.from({ length: dice.between(1, MOST_CHANGES) }, () => changeOf(dice))
  return list.toSpliced(dice.below(list.length + 1), 0, [{ does: Does.TELL }]).flat()
}
const planOf = (dice: Dice): OpenFilesPlan => ({
  isChecked: dice.chance(0.5),
  programs: Array.from({ length: dice.between(1, MOST_PROGRAMS) }, () => stepsOf(dice)),
  keeps: dice.pick(KEEPS),
  ends: dice.chance(DEATH),
  closes: dice.chance(CLOSES),
})
/** Only the last steps can go, because each needs what those before it have opened. */
function* smaller(plan: OpenFilesPlan): Generator<OpenFilesPlan> {
  const { programs } = plan
  if (programs.length > 1) yield { ...plan, programs: programs.slice(0, -1) }
  for (const [program, steps] of programs.entries())
    if (steps.length > 0) yield { ...plan, programs: programs.with(program, steps.slice(0, -1)) }
  if (plan.closes) yield { ...plan, closes: false }
  if (plan.keeps > 0) yield { ...plan, keeps: 0 }
}

const ONLY_IN_ORDERS: ReadonlySet<string> = new Set([
  OpenFilesMoment.TIDIED,
  OpenFilesMoment.STOPPED,
  OpenFilesMoment.LEFT,
])
export const openFiles: Recipe<OpenFilesPlan> = {
  name: "open-files",
  program: join(import.meta.dir, "open-files-program.ts"),
  always: Object.values<string>(OpenFilesProperty).concat(
    // Nobody sleeps here for a call.
    Object.values(PartProperty).filter((property) => property !== PartProperty.CALLED),
    Object.values(ThreadProperty),
  ),
  sometimes: Object.values(OpenFilesMoment).filter((one) => !ONLY_IN_ORDERS.has(one)),
  changes: CHANGES.concat(copiesText),
  globals: checks,
  actors: MOST_PROGRAMS + 1,
  length: 3000,
  limit: 200_000,
  holdups: { seeds: 0, actors: 0, odds: [0], oddsAtRisk: [0], ms: [1] },
  plan: planOf,
  actorsOf: (plan) => pageOf(plan) + 1,
  mortals: ({ ends, programs }) => (ends ? Array.from(programs.keys()) : []),
  smaller: (plan) => Array.from(smaller(plan)),
}
