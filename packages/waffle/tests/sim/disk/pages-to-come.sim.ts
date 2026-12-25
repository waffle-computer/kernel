import { expect, test } from "bun:test"
import { prepareSubject, runCase } from "../engine.ts"
import { pagesToCome, pagesToComeBesideFile } from "./cases.ts"
import { OrderCheck } from "./checks.ts"
import { Known } from "./known.ts"
import { Survival } from "./medium.ts"
import { noPageMissed } from "./mutants.ts"
import { fates } from "./order.ts"
import type { DiskInput } from "./scenario.ts"
import { HANG_MS } from "../seed-tests.ts"
import { orderSuite } from "./suite.ts"

const suite = { ...orderSuite, mutants: [noPageMissed] }
/**
 * Of the flush before, only the newest write arrives, which is the commit without the contents that it names. Of what is on
 * its way it is the one before that: the root record, which says that the commit was saved.
 */
const withoutContents = async (input: DiskInput, fault?: string) => {
  const decisions = fates([Survival.ONLY, 0], [Survival.ONLY, 1])
  const { violation, coverage } = await runCase(await prepareSubject(suite, fault), {
    seed: 0n,
    input,
    decisions,
  })
  return { violation, known: coverage.sometimes[Known.PAGES_TO_COME] ?? 0 }
}

// When the first one is not reached any more, it is repaired. Then take it out of `known.ts`.
test(
  "a loss is told when only pages are missing that nobody reads, which is known",
  async () => {
    const { violation, known } = await withoutContents(pagesToCome)
    expect(violation).toBeUndefined()
    expect(known).toBeGreaterThan(0)
    // The planted fault says nothing there. It fails later, because the next owner cannot write the last commit again.
    expect((await withoutContents(pagesToCome, noPageMissed.name)).known).toBe(0)
  },
  HANG_MS,
)

test(
  "a loss has to be told when a page of a whole file is missing beside them",
  async () => {
    expect(await withoutContents(pagesToComeBesideFile)).toEqual({ violation: undefined, known: 0 })
    const { violation } = await withoutContents(pagesToComeBesideFile, noPageMissed.name)
    expect(violation?.property).toBe(OrderCheck.TELLS)
    expect(violation?.cause).toBe("changes are missing, and nobody is told")
  },
  HANG_MS,
)
