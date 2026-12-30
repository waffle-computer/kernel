import { expect, test } from "bun:test"
import {
  prepareSubject,
  runCase,
  type RunReport,
  SeededDecisions,
  type Subject,
  type Suite,
  Verdict,
} from "../../engine.ts"
import { HANG_MS, testFaults, testSeeds } from "../../seed-tests.ts"
import { FixedWitness } from "./checks.ts"
import { FixedSearch } from "./fixed-input.ts"
import { fixedMutants } from "./mutants.ts"

const SEEDS = 100
const SEED = 0n

const playIn = (subject: Subject, search: FixedSearch): Promise<RunReport> =>
  runCase(subject, { seed: SEED, input: { search }, decisions: new SeededDecisions(SEED) })

/** What is allowed to go wrong there, and does. When it no longer does, take the limit out that `torn-records.ts` has for it. */
const REACHED_IN: Readonly<Partial<Record<FixedSearch, string[]>>> = {
  [FixedSearch.TWO_TORN_RECORDS]: [FixedWitness.TWO_TORN_RECORDS],
}
export async function testFixed(fixedSuite: Suite, leftOutSuite: Suite): Promise<void> {
  const code = await prepareSubject(fixedSuite)
  test.each(Object.values(FixedSearch))(
    "%s: the store keeps its promises",
    async (search) => {
      const { verdict, violation, coverage } = await playIn(code, search)
      expect(violation).toBeUndefined()
      expect(verdict).toBe(Verdict.PASSED)
      expect(Object.keys(coverage.sometimes)).toEqual(REACHED_IN[search] ?? [])
    },
    HANG_MS,
  )

  const plantedIn = fixedMutants.flatMap(({ name, foundIn, alsoIn = [], caughtBy }) =>
    [foundIn].concat(alsoIn).map((search) => [search, name, caughtBy] as const),
  )
  test.each(plantedIn)(
    "%s finds %s",
    async (search, name, caughtBy) => {
      const { violation } = await playIn(await prepareSubject(fixedSuite, name), search)
      expect(violation?.property).toBe(caughtBy)
    },
    HANG_MS,
  )

  testSeeds(leftOutSuite, SEEDS)
  testFaults(leftOutSuite)
}
