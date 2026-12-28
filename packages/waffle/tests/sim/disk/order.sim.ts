import { expect, test } from "bun:test"
import { prepareSubject, runCase, type SuiteMutant } from "../engine.ts"
import { HANG_MS, testSeeds } from "../seed-tests.ts"
import { lossBesideGap } from "./cases.ts"
import { OrderCheck } from "./checks.ts"
import { Survival } from "./medium.ts"
import { fates } from "./order.ts"
import { diskFile } from "./sources.ts"
import { orderSuite } from "./suite.ts"

const SEEDS = 30
testSeeds(orderSuite, SEEDS)

// Only the log arrives for the first write. Either the next commit is gone but the third survives,
// or only the log of the second arrives too, so the mount skips it.
const late: readonly [SuiteMutant, Survival, Survival][] = [
  [
    {
      name: "gap-hides-missing-contents",
      file: diskFile("recovery.ts"),
      find: "found.isHurt ? beforeLast",
      replace: "found.isHurt && !found.isCut ? beforeLast",
      caughtBy: OrderCheck.TELLS,
    },
    Survival.NONE,
    Survival.ALL,
  ],
  [
    {
      name: "skipped-commit-hides-missing-contents",
      file: diskFile("segment-log.ts"),
      find: "    reader.isHurt = true\n    reader.lookFurther()",
      replace: "    reader.isCut = true\n    reader.lookFurther()",
      caughtBy: OrderCheck.TELLS,
    },
    Survival.ONLY,
    Survival.NONE,
  ],
]
test.each(late.map(([fault, second, third]) => [fault.name, fault, second, third] as const))(
  "a late warning is caught with %s",
  async (_, fault, second, third) => {
    const suite = { ...orderSuite, mutants: [fault] }
    const play = async (name?: string) => {
      const subject = await prepareSubject(suite, name)
      const decisions = fates([Survival.ONLY, 0], [second, 0], [third, 0])
      return (await runCase(subject, { seed: 0n, input: lossBesideGap, decisions })).violation
    }
    expect(await play()).toBeUndefined()
    const violation = await play(fault.name)
    expect(violation?.property).toBe(fault.caughtBy)
    expect(violation?.cause).toBe("changes are missing since another time than it is told")
  },
  HANG_MS,
)
