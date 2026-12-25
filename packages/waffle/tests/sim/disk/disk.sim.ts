import { expect, test } from "bun:test"
import { prepareSubject, Verdict } from "../engine.ts"
import { caseNames, cases } from "./cases.ts"
import { mutants } from "./mutants.ts"
import { HANG_MS, testSeeds } from "../seed-tests.ts"
import { diskSuite } from "./suite.ts"
import { runInput } from "./trace.ts"

const SEEDS = 100

const code = await prepareSubject(diskSuite)

for (const name of caseNames) {
  test(
    `${name} loses nothing`,
    async () => {
      const { verdict, violation } = await runInput(code, cases[name])
      expect(violation).toBeUndefined()
      expect(verdict).toBe(Verdict.PASSED)
    },
    HANG_MS,
  )
}

testSeeds(diskSuite, SEEDS)

for (const { name, foundIn, caughtBy } of mutants) {
  test(
    `${foundIn} finds ${name}`,
    async () => {
      const broken = await prepareSubject(diskSuite, name)
      const { violation } = await runInput(broken, cases[foundIn])
      expect(violation?.property).toBe(caughtBy)
    },
    HANG_MS,
  )
}
