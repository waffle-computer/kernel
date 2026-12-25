import { expect, test } from "bun:test"
import { prepareSubject, runCase, SeededDecisions, Verdict } from "../engine.ts"
import { HANG_MS, testFaults, testSeeds } from "../seed-tests.ts"
import type { TabsInput } from "./acts.ts"
import { besideKnown, knownCases } from "./cases.ts"
import { Known } from "./known.ts"
import { tabsSuite } from "./suite.ts"

const SEEDS = 200
/** What the history leaves open, such as how long each save takes, is drawn so many times. */
const DRAWS = 40

const code = await prepareSubject(tabsSuite)

test.each(Object.values(Known))(
  "%s is still there",
  async (known) => {
    let met = 0
    for (let draw = 0; draw < DRAWS; draw++) {
      const decisions = new SeededDecisions(BigInt(draw))
      const report = await runCase(code, { seed: 0n, input: knownCases[known], decisions })
      expect(report.violation).toBeUndefined()
      expect(report.verdict).toBe(Verdict.PASSED)
      if (known in report.coverage.sometimes) met++
    }
    expect(met).toBeGreaterThan(0)
  },
  HANG_MS,
)

/** The rules that some draw of this history breaks. */
async function brokenBy(input: TabsInput, fault?: string): Promise<string[]> {
  const subject = fault ? await prepareSubject(tabsSuite, fault) : code
  const broken = new Set<string>()
  for (let draw = 0; draw < DRAWS; draw++) {
    const decisions = new SeededDecisions(BigInt(draw))
    const { violation } = await runCase(subject, { seed: 0n, input, decisions })
    if (violation) broken.add(violation.property)
  }
  return Array.from(broken)
}
test.each(Object.entries(besideKnown))(
  "its history finds %s",
  async (name, input) => {
    const { caughtBy } = tabsSuite.mutants.find((fault) => fault.name === name)!
    expect(await brokenBy(input)).toEqual([])
    expect(await brokenBy(input, name)).toContain(caughtBy)
  },
  HANG_MS,
)

testSeeds(tabsSuite, SEEDS)
testFaults(
  tabsSuite,
  tabsSuite.mutants.map(({ name }) => name).filter((name) => !(name in besideKnown)),
)
