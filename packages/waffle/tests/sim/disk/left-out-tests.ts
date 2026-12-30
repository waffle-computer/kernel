import { expect, test } from "bun:test"
import { prepareSubject, runCase, type SuiteMutant } from "../engine.ts"
import { HANG_MS } from "../seed-tests.ts"
import { leftOutAtTheEndOnLooseDisk, leftOutOnLooseDisk } from "./cases.ts"
import { Survival } from "./medium.ts"
import { doubtfulCommitSettles, savesTooEarly, shorterBeforeRecord } from "./mutants.ts"
import { fates } from "./order.ts"
import { turnsOf } from "./trace.ts"
import type { DiskSuite } from "./suite.ts"

/** The first save after a block had to be left out. The disk loses all flushes that can be missing, and one is on its way. */
interface FirstSave {
  readonly name: string
  readonly suite: DiskSuite
  readonly input: typeof leftOutOnLooseDisk
  /** What arrives of that one, and which write, counted back from the newest. */
  readonly arrives: readonly [kind: Survival, at: number]
  readonly fault: SuiteMutant
}
const LOST = [Survival.NONE, 0] as const
async function play({ suite, input, arrives, fault }: FirstSave, name?: string) {
  const subject = await prepareSubject({ ...suite, mutants: [fault] }, name)
  const decisions = fates(LOST, LOST, LOST, LOST, arrives)
  const report = await runCase(subject, { seed: 0n, input, decisions })
  if (!name) expect(turnsOf(report).filter(({ missed }) => missed > 0)).toEqual([])
  return report.violation
}

export function testLeftOut(orderSuite: DiskSuite, shortSuite: DiskSuite): void {
  const saves: readonly FirstSave[] = [
    {
      name: "new contents arrive without the piece of the log behind them",
      suite: orderSuite,
      input: leftOutOnLooseDisk,
      arrives: [Survival.ONLY, 1],
      fault: doubtfulCommitSettles,
    },
    {
      name: "new contents arrive one flush before the root record is safe",
      suite: orderSuite,
      input: leftOutOnLooseDisk,
      arrives: [Survival.ONLY, 1],
      fault: savesTooEarly,
    },
    {
      name: "the file is shorter, and nothing else arrives",
      suite: shortSuite,
      input: leftOutAtTheEndOnLooseDisk,
      arrives: [Survival.FIRST, 0],
      fault: shorterBeforeRecord,
    },
  ]
  test.each(saves)(
    "a saved file is still there when $name",
    async (save) => {
      expect(await play(save)).toBeUndefined()
      const { name, caughtBy } = save.fault
      expect((await play(save, name))?.property).toBe(caughtBy)
    },
    HANG_MS,
  )
}
