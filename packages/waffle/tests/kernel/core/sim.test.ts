/** What stands in for `memory.copy` in the tests has to refuse what the instruction refuses. */
import { expect, test } from "bun:test"
import { move } from "./sim.ts"

const SIZE = 16
const countUp = (): Uint8Array => Uint8Array.from({ length: SIZE }, (_, i) => i)

test("a copy may go right up to the end of the memory", () => {
  const bytes = countUp()
  move(bytes, SIZE - 4, 0, 4)
  expect(Array.from(bytes.subarray(SIZE - 4))).toEqual([0, 1, 2, 3])
})

test.each([
  ["one byte past the end", SIZE - 3, 0, 4],
  ["from one byte past the end", 0, SIZE - 3, 4],
  ["with a length below zero", 0, 0, -1],
  ["to an address below zero", -1, 0, 1],
  ["of nothing past the end", SIZE + 1, 0, 0],
])("a copy %s is an error and moves nothing", (_name, to, from, length) => {
  const bytes = countUp()
  expect(() => move(bytes, to, from, length)).toThrow(RangeError)
  expect(bytes).toEqual(countUp())
})
