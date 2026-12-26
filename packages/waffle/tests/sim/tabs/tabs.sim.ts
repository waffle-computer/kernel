import { expect, test } from "bun:test"
import { prepareSubject, runCase, SeededDecisions, Verdict } from "../engine.ts"
import { HANG_MS, testFaults, testSeeds } from "../seed-tests.ts"
import type { TabsInput } from "./acts.ts"
import { excusedCases, FIRST_DRAW, faultCases, repairedCases } from "./cases.ts"
import { tabsSuite } from "./suite.ts"

/** About one seed in a hundred has a tab that waits for a leader that the browser has stopped. */
const SEEDS = 600
/** What the history leaves open, such as how long each save takes, is drawn so many times. */
const DRAWS = 40

const code = await prepareSubject(tabsSuite)

/** None of the draws breaks a rule. */
async function goesWell(input: TabsInput): Promise<void> {
  for (let draw = 0; draw < DRAWS; draw++) {
    const decisions = new SeededDecisions(BigInt(draw))
    const report = await runCase(code, { seed: 0n, input, decisions })
    expect(report.violation).toBeUndefined()
    expect(report.verdict).toBe(Verdict.PASSED)
  }
}

const allGood = Object.entries({ ...repairedCases, ...excusedCases })
test.each(allGood)("%s goes well", (_name, input) => goesWell(input), HANG_MS)

/** The rules that some draw of this history breaks. */
async function brokenBy(input: TabsInput, first = 0, fault?: string): Promise<string[]> {
  const subject = fault ? await prepareSubject(tabsSuite, fault) : code
  const broken = new Set<string>()
  for (let draw = first; draw < first + DRAWS; draw++) {
    const decisions = new SeededDecisions(BigInt(draw))
    const { violation } = await runCase(subject, { seed: 0n, input, decisions })
    if (violation) broken.add(violation.property)
  }
  return Array.from(broken)
}
test.each(Object.entries(faultCases))(
  "its history finds %s",
  async (name, input) => {
    const { caughtBy } = tabsSuite.mutants.find((fault) => fault.name === name)!
    const first = FIRST_DRAW[name]
    expect(await brokenBy(input, first)).toEqual([])
    expect(await brokenBy(input, first, name)).toContain(caughtBy)
  },
  HANG_MS,
)

testSeeds(tabsSuite, SEEDS)
testFaults(
  tabsSuite,
  tabsSuite.mutants.map(({ name }) => name).filter((name) => !(name in faultCases)),
)
