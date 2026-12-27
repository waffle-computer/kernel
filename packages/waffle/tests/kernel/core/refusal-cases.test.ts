import { expect, test } from "bun:test"
import coreScripts from "../suites/core-scripts.ts"
import { PART, REFUSED, refusals } from "./refusal-cases.ts"

test("the scheduled parts run every refusal case exactly once", () => {
  const names = (args: string[]) => refusals(args).map(({ name }) => name)
  const all = names([])
  const parts = coreScripts.parts.filter((name) => name.startsWith(`${REFUSED} `))
  expect(parts.length).toBeGreaterThan(1)
  const scheduled = parts.flatMap((name) => names(name.split(" with ")[0]!.split(" ").slice(1)))
  expect(scheduled.sort()).toEqual(all.sort())
  expect(new Set(scheduled).size).toBe(all.length)
})

test("an unknown part cannot silently skip the checks", () => {
  expect(() => refusals([PART, "unknown"])).toThrow("Unknown refusal group")
})

test("direct invocation still selects substrings across groups", () => {
  const found = refusals(["a table", "a path that forgets"]).map(({ name }) => name)
  expect(found).toEqual(["a table of numbers", "a path that forgets the lock"])
})
