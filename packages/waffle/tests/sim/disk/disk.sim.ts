import { expect, test } from "bun:test"
import { prepareSubject, Verdict } from "../engine.ts"
import { caseNames, cases } from "./cases.ts"
import { answersIn, answersOnFullDisk, expectInterruption, heard, heardIn } from "./heard.ts"
import { mutants } from "./mutants.ts"
import { HANG_MS, testSeeds } from "../seed-tests.ts"
import { diskSuite } from "./suite.ts"
import { runDefect, runInput, turnsOf } from "./trace.ts"

const SEEDS = 100

const code = await prepareSubject(diskSuite)

for (const name of caseNames) {
  test(
    `${name} loses nothing`,
    async () => {
      const report = await runInput(code, cases[name])
      expect(report.violation).toBeUndefined()
      expect(report.verdict).toBe(Verdict.PASSED)
      // A stop or a fault that no longer comes would leave a case that tries nothing. Whether it changes anything, this can't say.
      expect(turnsOf(report).filter(({ missed }) => missed > 0)).toEqual([])
      expectInterruption(name, report, false)
      const known = heard[name]
      if (known) expect(heardIn(report)).toEqual(known)
    },
    HANG_MS,
  )
}

test(
  "a program that waits for room on a full disk can try again",
  async () => {
    const report = await runInput(code, cases["contents-wait-for-room-on-a-full-disk"])
    expect(answersIn(report)).toEqual(answersOnFullDisk.TYPESCRIPT)
  },
  HANG_MS,
)

testSeeds(diskSuite, SEEDS)

const plantedIn = mutants.flatMap((defect) =>
  [defect.foundIn]
    .concat(defect.alsoIn ?? [])
    .map((found) => [found, defect.name, defect] as const),
)
test.each(plantedIn)(
  "%s finds %s",
  async (found, name, defect) => {
    const broken = await prepareSubject(diskSuite, name)
    const { violation } = await runDefect(broken, cases[found], defect)
    expect(violation?.property).toBe(defect.caughtBy)
  },
  HANG_MS,
)
/** The same bits harmed, without the fault: only the fault may make the test above find something. */
test.each(plantedIn.filter(([, , { harmedWord }]) => harmedWord !== undefined))(
  "%s loses nothing where it shows %s",
  async (found, _, defect) => {
    const { verdict, violation } = await runDefect(code, cases[found], defect)
    expect(violation).toBeUndefined()
    expect(verdict).toBe(Verdict.PASSED)
  },
  HANG_MS,
)
