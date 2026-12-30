import { parseArgs } from "node:util"
import { prepareSubject, runSeed } from "../engine.ts"
import { beyondInRust, diskSuitesInRust } from "../rust/disk-suites.ts"
import { tally } from "./order.ts"
import { diskSuite } from "./suite.ts"
import { beyondSuites, diskSuites } from "./suites.ts"

/**
 * How often ordinary seeds show something, without making any of it smaller:
 * `bun rates.ts [--suite NAME] [--first SEED] SECONDS [clean|DEFECT…]`. For work on what the suite tries.
 */
const CLEAN = "clean"
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    first: { type: "string", default: "0" },
    suite: { type: "string", default: diskSuite.name },
  },
})
const suite = diskSuites
  .concat(beyondSuites, diskSuitesInRust, beyondInRust)
  .find(({ name }) => name === values.suite)
if (!suite) throw new Error(`No suite ${values.suite}`)
const [seconds = "10", ...chosen] = positionals
const first = BigInt(values.first)
const names = chosen.length > 0 ? chosen : [CLEAN].concat(suite.mutants.map(({ name }) => name))

for (const name of names) {
  const subject = await prepareSubject(suite, name === CLEAN ? undefined : name)
  const found = new Map<string, bigint[]>()
  const details = new Map<string, string>()
  const reached = new Map<string, number>()
  const end = performance.now() + Number(seconds) * 1000
  let seed = first
  tally.cuts = 0
  for (; performance.now() < end; seed++) {
    const { verdict, violation, coverage } = await runSeed(subject, seed)
    for (const state of Object.keys(coverage.sometimes)) {
      reached.set(state, (reached.get(state) ?? 0) + 1)
    }
    if (!violation && verdict === "passed") continue
    const what = violation ? `${violation.property}: ${violation.cause}` : verdict
    if (violation && !found.has(what)) details.set(what, violation.detail)
    found.set(what, (found.get(what) ?? []).concat(seed))
  }
  const count = Number(seed - first)
  console.log(
    `${name}: ${count} seeds, ${(count / Number(seconds)).toFixed(0)} a second, ${tally.cuts} power cuts out of order`,
  )
  for (const [what, seeds] of found) {
    const some = seeds.slice(0, 5).map((failed) => `0x${failed.toString(16)}`)
    const each = Math.ceil(count / seeds.length)
    console.log(`  ${seeds.length} times, once in ${each}: ${what}, first ${some.join(" ")}`)
    console.log(`    ${details.get(what) ?? ""}`)
  }
  if (name === CLEAN)
    for (const [state, count] of reached) console.log(`  ${count} reached ${state}`)
}
