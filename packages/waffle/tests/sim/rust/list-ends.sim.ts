import { expect, test } from "bun:test"
import { goneTurns } from "../disk/known-points.ts"
import { testListEnds } from "../disk/list-ends-tests.ts"
import { diskInRustWith } from "./disk-suites.ts"

testListEnds("rust", diskInRustWith)

test.each([
  ["broken", ["wipe-is-lost/1"]],
  // This turn has no known point at a call.
  ["call-read", []],
])(
  "a turn that is gone matters to a sweep of %s only for its known points there",
  (chosen, gone) => {
    const isChosen = (event: string): boolean => event.includes(chosen)
    expect(goneTurns(["wipe-is-lost"], new Set(["wipe-is-lost/0"]), isChosen)).toEqual(gone)
    expect(goneTurns(["wipe-is-lost"], new Set(["wipe-is-lost/1"]), isChosen)).toEqual([])
  },
)
