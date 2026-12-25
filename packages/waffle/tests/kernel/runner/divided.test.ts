/** How the groups of a suite are divided among its parts. */
import { expect, test } from "bun:test"
import { divided, groupOf } from "./divided.ts"

const SECONDS = { long: 60, middle: 40, short: 30, small: 20, tiny: 10 }

test("the parts have about the same to do, and each group is in one of them", () => {
  const partOf = divided(Object.keys(SECONDS), SECONDS, 3)
  expect(Object.fromEntries(partOf)).toEqual({ long: 0, middle: 1, short: 2, small: 2, tiny: 1 })
})

test("every part comes to the same result, in whatever order the groups are", () => {
  const groups = Object.keys(SECONDS).concat("one that is new", "another")
  const wanted = divided(groups, SECONDS, 3)
  const other = divided(groups.toReversed().concat(groups), SECONDS, 3)
  expect(new Map(Array.from(other).toSorted())).toEqual(new Map(Array.from(wanted).toSorted()))
})

test("a group without a time runs too, and counts as an average one", () => {
  const partOf = divided(["long", "new", "tiny"], SECONDS, 2)
  expect(Object.fromEntries(partOf)).toEqual({ long: 0, new: 1, tiny: 1 })
})

test("the group of a case ends at the first colon", () => {
  expect(groupOf("page files: a name: with colons")).toBe("page files")
})
