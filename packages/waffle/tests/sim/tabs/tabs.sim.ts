import { expect, test } from "bun:test"
import { HANG_MS, testFaults, testSeeds } from "../disk/seed-tests.ts"
import { prepareSubject, runCase, SeededDecisions, Verdict } from "../engine.ts"
import { knownCases } from "./cases.ts"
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

testSeeds(tabsSuite, SEEDS)
testFaults(tabsSuite)
