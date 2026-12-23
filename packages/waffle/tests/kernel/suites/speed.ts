/** Compares how fast two commits are. The README says how to ask. */
import { appendFileSync } from "node:fs"
import { join } from "node:path"
import { Kernel, When } from "../runner/names.ts"
import { buildPrograms } from "../runner/programs.ts"
import { siteOf } from "../runner/sites.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"
import {
  type Browsers,
  type Pair,
  type Round,
  compare,
  Passes,
  Verdict,
} from "../speed/comparison.ts"
import { type Request, requestFrom } from "../speed/request.ts"
import { GUESTS, ROWS } from "../speed/rows.ts"
import { buildSide, isToday, type Side } from "../speed/sides.ts"
import { shortName, tableOf } from "../speed/table.ts"
import { Visitor } from "../speed/visitor.ts"

const suite: Suite = {
  about: "How fast two commits are",
  engines: BROWSERS,
  kernels: ONLY_NEW,
  parts: ["all"],
  limitMs: 100 * MINUTE_MS,
  when: When.Night,
  isHidden: true,
  site: siteOf,
  guests: () => GUESTS,
  async run(run: TestRun): Promise<void> {
    const request = requestFrom(run.plan.wanted)
    const names = request.befores.concat(request.after)
    const sides = await Promise.all(
      names.map((name, at) => buildSide(name, join(run.plan.folder, `side-${at}`))),
    )
    if (sides.some(isToday))
      await buildPrograms(Kernel.Today, new Map([[run.plan.suite, GUESTS]]), run.plan.folder)
    const after = sides.pop()!
    for (const before of sides) {
      const title = `${shortName(before)} before, ${shortName(after)} after`
      await run.test(title, () => compareSides(run, [before, after], request))
    }
  },
}
export default suite

/** Answers which rows are slower. */
async function compareSides(
  run: TestRun,
  sides: Pair<Side>,
  { words, aim, raw }: Request,
): Promise<string | undefined> {
  const rows = ROWS.filter(
    ({ name }) => words.length === 0 || words.some((word) => name.includes(word)),
  )
  if (rows.length === 0) throw new Error("no row has such a name")
  const report = (round: Round): void => {
    if (raw) appendFileSync(raw, `${JSON.stringify(Object.fromEntries(round))}\n`)
  }
  const passes = sides.some(isToday) ? Passes.WithToday : Passes.Usual
  const open = async (): Promise<Browsers> => [
    await openBoth(run, sides, 0),
    await openBoth(run, sides, 1),
  ]
  const comparison = await compare(open, rows, aim, passes, report)
  run.note(tableOf(comparison, sides, run))
  const slower = comparison.rows.filter(({ verdict }) => verdict === Verdict.Slower)
  return slower.length === 0 ? undefined : slower.map(({ row }) => `slower: ${row.name}`).join("\n")
}
/** A browser with both sides. Its profile is in the folder of the first that opens. */
async function openBoth(run: TestRun, sides: Pair<Side>, first: 0 | 1): Promise<Pair<Visitor>> {
  const onlyTime = sides.some(isToday)
  const one = await Visitor.open(run, sides[first], { onlyTime })
  const other = await Visitor.open(run, sides[1 - first]!, { onlyTime, beside: one })
  return first === 0 ? [one, other] : [other, one]
}
