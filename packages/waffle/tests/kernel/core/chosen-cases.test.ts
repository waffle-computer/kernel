import { expect, test } from "bun:test"
import { join } from "node:path"
import { casesFor } from "./chosen-cases.ts"

const CASES = { "makes free meanwhile": 1, "makes a pipe": 2, "ends at any step": 3 }
const needsSteps = (name: string): boolean => name.includes("at any step")

test("without a word all cases run that this build can run, and the others are named", () => {
  const { runs, leftOut } = casesFor(CASES, [], needsSteps)
  expect(runs).toEqual([
    ["makes free meanwhile", 1],
    ["makes a pipe", 2],
  ])
  expect(leftOut).toEqual(["ends at any step"])
})
test("a case runs once, also when it has two of the words", () => {
  expect(casesFor(CASES, ["free", "makes free"]).runs).toEqual([["makes free meanwhile", 1]])
})
test("a word that no case has is refused, also beside one that a case has", () => {
  const { "makes free meanwhile": free, ...others } = CASES
  const renamed = { "frees meanwhile": free, ...others }
  expect(() => casesFor(renamed, ["makes free meanwhile"])).toThrow("makes free meanwhile")
  expect(() => casesFor(CASES, ["a pipe", "a socket"])).toThrow("has: a socket")
})
test("the shares have each case once, and there is no other one", () => {
  const shareOf = (words: readonly string[]) => casesFor(CASES, words).runs.map(([name]) => name)
  expect(shareOf(["1/2"])).toEqual(["makes free meanwhile", "ends at any step"])
  expect(shareOf(["2/2"])).toEqual(["makes a pipe"])
  for (const share of ["0/2", "3/2", "1/0", "4/4"])
    expect(() => casesFor(CASES, [share]), share).toThrow()
})
test("a run of nothing is refused: without cases, or with all of them left out", () => {
  expect(() => casesFor({}, [])).toThrow("none of the 0 cases")
  expect(() => casesFor(CASES, [], () => true)).toThrow("none of the 3 cases")
  expect(() => casesFor(CASES, ["at any step"], needsSteps)).toThrow("has: at any step")
})

/** One for each way in which a script goes through its cases. */
for (const script of ["borders", "messages", "readers", "refused", "times"]) {
  test(`${script} fails when no case has the name that it is given`, () => {
    const run = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, `${script}.ts`), "no case has this name"],
      { env: { ...process.env, LAB_CORE: "rust" } },
    )
    expect(run.stderr.toString()).toContain("no case that runs on this build has")
    expect(run.exitCode).not.toBe(0)
  })
}
