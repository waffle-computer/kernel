import { expect, test } from "bun:test"
import { prepareSubject, runCase } from "../engine.ts"
import {
  lastPagesArrive,
  pagesToCome,
  pagesToComeBesideFile,
  pagesWithoutName,
  pagesWithoutNameBesideFile,
} from "./cases.ts"
import { OrderCheck } from "./checks.ts"
import { isKnown } from "../known.ts"
import { Known } from "./known.ts"
import { Survival } from "./medium.ts"
import { LastCommitFault, lastCommitMutants } from "./mutants.ts"
import { fates } from "./order.ts"
import type { DiskInput } from "./scenario.ts"
import { HANG_MS } from "../seed-tests.ts"
import type { DiskSuite } from "./suite.ts"

export function testPagesToCome(orderSuite: DiskSuite): void {
  const suite = { ...orderSuite, mutants: lastCommitMutants }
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
    return { violation, known: Object.keys(coverage.sometimes).filter(isKnown) }
  }

  // When one of these is not reached any more, it is repaired. Then take it out of `known.ts`.
  test.each([
    [
      "of a file that is still being brought",
      pagesToCome,
      Known.PAGES_TO_COME,
      LastCommitFault.ANY_TO_COME,
    ],
    [
      "of a file without a name",
      pagesWithoutName,
      Known.PAGES_WITHOUT_NAME,
      LastCommitFault.ANY_WITHOUT_NAME,
    ],
  ] as const)(
    "a loss is told when only pages %s are missing, which is known",
    async (_whose, input, reason, fault) => {
      expect(await withoutContents(input)).toEqual({ violation: undefined, known: [reason] })
      // The planted fault says nothing there. It fails later, because the next owner cannot write the last commit again.
      expect((await withoutContents(input, fault)).known).toEqual([])
    },
    HANG_MS,
  )

  test.each([
    ["of a whole file is missing beside them", pagesToComeBesideFile, LastCommitFault.ANY_TO_COME],
    [
      "is missing that came with the last of its file",
      lastPagesArrive,
      LastCommitFault.ASKED_TOO_EARLY,
    ],
    [
      "of a whole file is missing beside one without a name",
      pagesWithoutNameBesideFile,
      LastCommitFault.ANY_WITHOUT_NAME,
    ],
  ] as const)(
    "a loss has to be told when a page %s",
    async (_which, input, fault) => {
      expect(await withoutContents(input)).toEqual({ violation: undefined, known: [] })
      const { violation } = await withoutContents(input, fault)
      expect(violation?.property).toBe(OrderCheck.TELLS)
      expect(violation?.cause).toBe("changes are missing, and nobody is told")
    },
    HANG_MS,
  )
}
