import { parseArgs } from "node:util"
import { APART } from "../../../store/disk/flushes.ts"
import { prepareSubject } from "../engine.ts"
import { refusedAndTorn, tornTwice, type TornVisit } from "./cases.ts"
import { chosenDefects } from "./defects.ts"
import { FaultKind } from "./device.ts"
import type { DiskInput } from "./scenario.ts"
import { diskSuite, diskSuiteWith } from "./suite.ts"
import { runInput, showTrace, turnsOf, type TurnNote } from "./trace.ts"

/**
 * Two visits of the same tab or of two, each with a torn root record, in every combination. Or with `--refused` two
 * visits of one tab where some writes are refused, and from some root record on all of them are torn:
 * `bun torn-pairs.ts [--refused] [--with DEFECT,…] [--part I/N] [--seconds S] [--all] [--show NUMBER]`. It ends at the
 * first one that is wrong, or with `--all` at the end. When the time is over, what has run is spread evenly over all of them.
 */
const { values } = parseArgs({
  options: {
    refused: { type: "boolean", default: false },
    with: { type: "string" },
    part: { type: "string", default: "0/1" },
    seconds: { type: "string", default: "Infinity" },
    all: { type: "boolean", default: false },
    show: { type: "string" },
  },
})
/** Before the mark, inside it, and after it. */
const LENGTHS = [20, 41, 64] as const
const FOREVER = 1_000
/** With one save the newest record is not safe yet, and after the others both are. */
const FIRST_SAVES = [1, APART + 1] as const
const KINDS = [FaultKind.TORN, FaultKind.TORN_ENDED] as const

const range = (count: number): number[] => Array.from({ length: count }, (_, i) => i)
type Visit = Pick<TornVisit, "tab" | "saves">
/** The tab of the first save, or another one. Then that one comes back, or a new one opens the volume. */
const shapes = FIRST_SAVES.flatMap((firstSaves) => [0, 1].map((tab) => ({ firstSaves, tab })))
  .flatMap((shape) => [1, 2, 3].map((saves) => ({ ...shape, one: { tab: shape.tab, saves } })))
  .flatMap((shape) => [shape.tab, shape.tab + 1].map((next) => ({ ...shape, next })))
  .flatMap((shape) => [1, 2].map((saves) => ({ ...shape, two: { tab: shape.next, saves } })))
const healthy = await prepareSubject(diskSuite)
const turnsIn = async (input: DiskInput): Promise<readonly TurnNote[]> =>
  turnsOf(await runInput(healthy, input))
/** How a visit's root records can be torn, when it writes so many of them. */
const tears = (
  visit: Visit,
  roots: number,
  times: readonly number[],
  kinds: readonly FaultKind[],
): readonly TornVisit[] =>
  range(roots)
    .flatMap((root) => LENGTHS.map((bytes) => ({ ...visit, root, bytes })))
    .flatMap((torn) => times.map((times) => ({ ...torn, times })))
    .flatMap((torn) => kinds.map((kind) => ({ ...torn, kind })))
const whole = (visit: Visit): TornVisit => ({
  ...visit,
  root: FOREVER,
  times: 0,
  bytes: 0,
  kind: FaultKind.TORN,
})
/** All pairs of one shape. A run without any harm says how many root records each of the two visits writes. */
async function pairsOf({
  firstSaves,
  one,
  two,
}: (typeof shapes)[number]): Promise<readonly (() => DiskInput)[]> {
  const [, first, second] = await turnsIn(tornTwice(firstSaves, [whole(one), whole(two)]))
  const others = tears(two, second!.roots, [1, FOREVER], [FaultKind.TORN])
  return tears(one, first!.roots, [1, 2], KINDS).flatMap((torn) =>
    others.map((other) => () => tornTwice(firstSaves, [torn, other])),
  )
}

/** The same for the visits where writes are refused. */
async function refusalsOf(saves: number, hasTrees: boolean): Promise<readonly (() => DiskInput)[]> {
  const undisturbed = { saves, hasTrees, nth: FOREVER, times: 0, root: FOREVER, again: FOREVER }
  const [, visit, back] = await turnsIn(refusedAndTorn(undisturbed))
  return range(visit!.writes)
    .flatMap((nth) => [1, 4].map((times) => ({ ...undisturbed, nth, times })))
    .flatMap((one) => range(visit!.roots).map((root) => ({ ...one, root })))
    .flatMap((one) => range(back!.roots).map((again) => () => refusedAndTorn({ ...one, again })))
}
async function chosen(): Promise<readonly (() => DiskInput)[]> {
  const parts = values.refused
    ? [1, 2, 3, 5].flatMap((saves) => [false, true].map((hasTrees) => refusalsOf(saves, hasTrees)))
    : shapes.map(pairsOf)
  return (await Promise.all(parts)).flat()
}
const inputs = await chosen()

/** Has no factor in common with the number of pairs, so steps of this length reach each of them once. */
const STRIDE = 10_007

const code = values.with ?? "as it is"
const subject = await prepareSubject(diskSuiteWith(code, ...chosenDefects(values.with)))
const run = (number: number) => runInput(subject, inputs[number]!())

/** True when it has looked, and nothing was wrong. */
async function all(): Promise<boolean> {
  const [part = 0, parts = 1] = values.part.split("/").map(Number)
  const found = new Map<string, number[]>()
  let runs = 0
  const end = performance.now() + Number(values.seconds) * 1000
  for (let nth = part; nth < inputs.length && performance.now() < end; nth += parts) {
    const i = (nth * STRIDE) % inputs.length
    const { verdict, violation } = await run(i)
    runs += 1
    if (verdict === "passed") continue
    const what = violation
      ? `${violation.property}: ${violation.cause}: ${violation.detail.split("\n")[0]}`
      : verdict
    found.set(what, (found.get(what) ?? []).concat(i))
    if (!values.all) break
  }
  const mode = values.refused ? "--refused " : ""
  for (const [what, numbers] of found) {
    console.log(`  ${numbers.length} times: ${what}, first ${numbers.slice(0, 5).join(" ")}`)
    console.log(`    line by line: bun ${import.meta.path} ${mode}--show ${numbers[0]}`)
  }
  console.log(`  ${code}: ${runs} of ${inputs.length} runs`)
  return runs > 0 && found.size === 0
}

async function show(number: number): Promise<void> {
  console.log(JSON.stringify(inputs[number]!()))
  showTrace(await run(number))
}

if (values.show) await show(Number(values.show))
else if (!(await all())) process.exitCode = 1
