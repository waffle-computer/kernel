/** How the groups of a suite are divided among its parts. */
import { expect, test } from "bun:test"
import { divided, groupOf } from "./divided.ts"

/** Their order by name is another one than by time. */
const SECONDS = { files: 20, streams: 60, boot: 10, network: 40, life: 30 }
const divide = (groups: readonly string[], parts: number): Record<string, number> =>
  Object.fromEntries(divided(groups, SECONDS, parts))

test("the longest group goes first, and each to the part that has the least to do", () => {
  expect(divide(Object.keys(SECONDS), 3)).toEqual({
    streams: 0,
    network: 1,
    life: 2,
    files: 2,
    boot: 1,
  })
})

test("every part comes to the same result, in whatever order the groups are", () => {
  // Nobody knows how long these take, so they count the same.
  expect(divide(["one", "other"], 2)).toEqual({ one: 0, other: 1 })
  expect(divide(["other", "one", "other"], 2)).toEqual({ one: 0, other: 1 })
})

test("a group without a time runs too, and counts as an average one", () => {
  // That is 32 seconds, more than `life`.
  expect(divide(["life", "files", "new"], 2)).toEqual({ new: 0, life: 1, files: 1 })
})

test("the group of a case ends at the first colon", () => {
  expect(groupOf("page files: a name: with colons")).toBe("page files")
})
