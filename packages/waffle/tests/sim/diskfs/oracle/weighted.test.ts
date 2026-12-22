import { expect, test } from "bun:test"
import { mixed, pickWeighted, type Weighted } from "./weighted.js"

const KINDS: readonly Weighted<string>[] = [
  [2, "write"],
  [1, "sync"],
  [1, "read"],
]

/** Every pick there is, in the order of the numbers that choose it. */
function allPicks(kinds: readonly Weighted<string>[]): string {
  const total = kinds.reduce((sum, [weight]) => sum + weight, 0)
  return Array.from({ length: total }, (_, number) => pickWeighted(kinds, () => number)).join(" ")
}

test("a mix makes some kinds more common and leaves others out", () => {
  expect(allPicks(mixed(KINDS, []))).toBe("write write sync read")
  expect(allPicks(mixed(KINDS, [0, 3]))).toBe("sync sync sync read")
})

test("a mix that leaves everything out is the usual one", () => {
  expect(mixed(KINDS, [0, 0, 0])).toEqual(KINDS)
})
