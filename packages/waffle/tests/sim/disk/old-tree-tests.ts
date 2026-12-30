import { expect, test } from "bun:test"
import { type Mutant, prepareSubject, Verdict } from "../engine.ts"
import { treeLacksPlaces } from "./cases.ts"
import { OLD_TREE_READ } from "./mutants.ts"
import { HANG_MS } from "../seed-tests.ts"
import { diskFile } from "./sources.ts"
import type { DiskSuite } from "./suite.ts"
import { runInput, turnsOf } from "./trace.ts"

/** Otherwise one read brings all nodes of a small tree, and a save finds them there. */
const ONE_BY_ONE: Mutant = {
  name: "nodes-come-one-by-one",
  file: diskFile("node-reader.ts"),
  find: "    if (this.touched.includes(window)) return true\n",
  replace: "",
}
export function testOldTree(make: (change: Mutant) => DiskSuite): void {
  const suite = { ...make(ONE_BY_ONE), mutants: [OLD_TREE_READ] }

  test(
    "a program reads what it has written when the file ended before the tree had the new places",
    async () => {
      const report = await runInput(await prepareSubject(suite), treeLacksPlaces)
      expect(report.violation).toBeUndefined()
      expect(report.verdict).toBe(Verdict.PASSED)
      expect(turnsOf(report).filter(({ missed }) => missed > 0)).toEqual([])
    },
    HANG_MS,
  )

  test(
    "there it is found when the tree is read as it is",
    async () => {
      const { violation } = await runInput(
        await prepareSubject(suite, OLD_TREE_READ.name),
        treeLacksPlaces,
      )
      expect(violation?.property).toBe(OLD_TREE_READ.caughtBy)
    },
    HANG_MS,
  )
}
