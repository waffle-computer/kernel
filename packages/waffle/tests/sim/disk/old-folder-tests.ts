import { expect, test } from "bun:test"
import { prepareSubject, runCase, SeededDecisions, type Suite } from "../engine.ts"
import { oldFolderOnLooseDisk, oldFolderWithTornRecord } from "./cases.ts"
import { DiskCheck, DiskWitness, OrderCheck, OrderWitness } from "./checks.ts"
import { FOLDER_FIRST, FREED_BLOCK_USED } from "./mutants.ts"
import type { DiskInput } from "./scenario.ts"
import { HANG_MS } from "../seed-tests.ts"
import type { DiskSuite } from "./suite.ts"
import { turnsOf } from "./trace.ts"

/** Which of the last flushes a power cut takes comes from the number of the run. In the first one, a rescue finds commits after a gap. */
const RUNS = 4

/** Run a case that begins with a folder that every mount empties. */
async function runOld(suite: Suite<DiskInput>, input: DiskInput, fault?: string) {
  const subject = await prepareSubject(
    { ...suite, mutants: [FOLDER_FIRST, FREED_BLOCK_USED] },
    fault,
  )
  const run = (seed: number) =>
    runCase(subject, { seed: BigInt(seed), input, decisions: new SeededDecisions(BigInt(seed)) })
  const reports = []
  for (let seed = 0; seed < (fault ? 1 : RUNS); seed++) reports.push(await run(seed))
  return {
    found: reports.flatMap(({ violation }) => (violation ? [violation.property] : [])),
    reached: new Set(reports.flatMap(({ coverage }) => Object.keys(coverage.sometimes))),
    /** Stops and faults of the case that never came. */
    missed: reports.flatMap(turnsOf).filter(({ missed }) => missed > 0),
  }
}

export function testOldFolder(
  orderSuite: DiskSuite,
  tornSuites: readonly [DiskSuite, DiskSuite],
): void {
  test(
    "an old folder is freed on a disk that can lose its last flushes",
    async () => {
      const { found, reached, missed } = await runOld(orderSuite, oldFolderOnLooseDisk)
      expect({ found, missed }).toEqual({ found: [], missed: [] })
      expect(reached).toContain(DiskWitness.FREED_SOME)
      expect(reached).toContain(OrderWitness.RESCUED)
    },
    HANG_MS,
  )

  const torn = tornSuites.map((suite, loose) => ({ suite, input: oldFolderWithTornRecord(loose) }))
  test.each(torn.map((one) => [one.suite.name, one] as const))(
    "an old folder is freed while a root record arrives only in part, in %s",
    async (_, { suite, input }) => {
      const { found, reached, missed } = await runOld(suite, input)
      expect({ found, missed }).toEqual({ found: [], missed: [] })
      expect(reached).toContain(DiskWitness.FREED_SOME)
    },
    HANG_MS,
  )

  test(
    "there it is found when freed blocks are used at once, or a folder goes before its files",
    async () => {
      const early = await runOld(orderSuite, oldFolderOnLooseDisk, FREED_BLOCK_USED.name)
      expect(early.found).toEqual([OrderCheck.STATE])
      const cases = [{ suite: orderSuite, input: oldFolderOnLooseDisk }].concat(torn)
      for (const { suite, input } of cases)
        expect((await runOld(suite, input, FOLDER_FIRST.name)).found).toEqual([DiskCheck.STATE])
    },
    HANG_MS,
  )
}
