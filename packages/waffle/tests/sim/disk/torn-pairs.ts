import { parseArgs } from "node:util"
import { APART } from "../../../store/disk/flushes.ts"
import { prepareSubject } from "../engine.ts"
import {
  FIRST_COMMIT,
  MARK,
  refusedAndTorn,
  tornTwice,
  type RefusedAndTorn,
  type TornVisit,
} from "./cases.ts"
import { chosenDefects } from "./defects.ts"
import { FaultKind } from "./device.ts"
import type { DiskInput } from "./scenario.ts"
import { diskSuiteWith } from "./suite.ts"
import { runInput, showTrace } from "./trace.ts"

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
/** While an owner waits, the mark and one record before and after it. Then each save can write one, and closing the volume one more. */
const rootsOf = (saves: number): number[] =>
  [0, 1, MARK, MARK + 1].concat(range(saves + 1).map((i) => FIRST_COMMIT + i))
function visits(
  savesMost: number,
  times: readonly number[],
  kinds: readonly FaultKind[],
): readonly TornVisit[] {
  const counts = Array.from({ length: savesMost }, (_, i) => i + 1)
  return [0, 1].flatMap((tab) =>
    counts
      .flatMap((saves) => rootsOf(saves).map((root) => ({ tab, saves, root })))
      .flatMap((visit) => LENGTHS.map((bytes) => ({ ...visit, tab, bytes })))
      .flatMap((visit) => times.map((times) => ({ ...visit, times })))
      .flatMap((visit) => kinds.map((kind) => ({ ...visit, kind }))),
  )
}
const second = visits(2, [1, FOREVER], [FaultKind.TORN])
const pairs = FIRST_SAVES.flatMap((saves) =>
  visits(3, [1, 2], KINDS).flatMap((one) => second.map((two) => [saves, [one, two]] as const)),
)
const refusals: readonly RefusedAndTorn[] = [1, 2, 3, 5]
  .flatMap((saves) => range(4 * (saves + 2) + FIRST_COMMIT).map((nth) => ({ saves, nth })))
  .flatMap((one) => [1, 4].map((times) => ({ ...one, times })))
  .flatMap((one) => range(one.saves + 3 + FIRST_COMMIT).map((root) => ({ ...one, root })))
  .flatMap((one) => range(3).map((again) => ({ ...one, again })))
  .flatMap((one) => [false, true].map((hasTrees) => ({ ...one, hasTrees })))
function chosen(): readonly (() => DiskInput)[] {
  if (values.refused) return refusals.map((one) => () => refusedAndTorn(one))
  return pairs.map((pair) => () => tornTwice(...pair))
}
const inputs = chosen()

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
