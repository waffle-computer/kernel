import { expect, test } from "bun:test"
import coreScripts from "../suites/core-scripts.ts"
import { Core } from "./builds.ts"
import { EXAMPLES, MAKING, makingBlocks, RECORDED } from "./making-parts.ts"
import { PART } from "./refusal-cases.ts"

function coverage(args: readonly string[], core: Core): (string | number)[] {
  return makingBlocks(args, core).flatMap<string | number>((block) => {
    if (block === EXAMPLES) return [EXAMPLES]
    if ("durable" in block) {
      const action = block.continues ? "continue" : "end"
      return [action + (block.durable ? "-disk" : "-memory")]
    }
    return Array.from({ length: block.count }, (_, index) => block.first + index)
  })
}

test("the scheduled making parts run each example group, seed and stop block exactly once", () => {
  for (const core of [Core.CHECKED, Core.RUST]) {
    const parts = coreScripts.parts.filter(
      (name) => name.startsWith(MAKING + " ") && name.endsWith(" with " + core),
    )
    if (core === Core.CHECKED) expect(parts.length).toBeGreaterThan(1)
    const scheduled = parts.flatMap((name) =>
      coverage(name.split(" with ")[0]!.split(" ").slice(1), core),
    )
    expect(scheduled).toEqual(coverage([], core))
    expect(new Set(scheduled).size).toBe(RECORDED + (core === Core.CHECKED ? 5 : 1))
  }
})

test("a direct making run can replay a seed or check new ones", () => {
  expect(coverage(["1", "21"], Core.RUST)).toEqual([EXAMPLES, 21])
  expect(coverage(["2", "41"], Core.CHECKED)).toEqual([
    EXAMPLES,
    41,
    42,
    "end-memory",
    "end-disk",
    "continue-memory",
    "continue-disk",
  ])
  expect(() => makingBlocks([PART], Core.CHECKED)).toThrow("Unknown making part")
  expect(() => makingBlocks([PART, "missing"], Core.CHECKED)).toThrow("Unknown making part")
  expect(() => makingBlocks([PART, "end-disk"], Core.RUST)).toThrow("Unknown making part")
})
