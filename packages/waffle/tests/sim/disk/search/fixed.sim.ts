import { expect, test } from "bun:test"
import {
  prepareSubject,
  runCase,
  type RunReport,
  SeededDecisions,
  type Subject,
  Verdict,
} from "../../engine.ts"
import { HANG_MS, testFaults, testSeeds } from "../../seed-tests.ts"
import { FixedSearch } from "./fixed-input.ts"
import { fixedSuite, leftOutSuite } from "./fixed.ts"
import { fixedMutants } from "./mutants.ts"

const SEEDS = 100
const SEED = 0n

const playIn = (subject: Subject, search: FixedSearch): Promise<RunReport> =>
  runCase(subject, { seed: SEED, input: { search }, decisions: new SeededDecisions(SEED) })

const code = await prepareSubject(fixedSuite)
test.each(Object.values(FixedSearch))(
  "%s: the store keeps its promises",
  async (search) => {
    const { verdict, violation, coverage } = await playIn(code, search)
    expect(violation).toBeUndefined()
    expect(verdict).toBe(Verdict.PASSED)
    expect(Object.keys(coverage.sometimes)).toEqual([])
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
