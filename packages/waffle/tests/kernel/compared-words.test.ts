/** The search for the next word that differs, on which every comparison of tables relies. */
import { expect, test } from "bun:test"
import { nextDifference } from "./compared-tables.ts"

/** Longer than what is compared in one go, and with a rest. */
const WORDS = 200_003
/** Around the beginning, both ends of what is compared at once, and the end. */
const PLACES = [0, 1, 63, 64, 65, 65_535, 65_536, 65_600, 65_601, 131_135, 131_136, WORDS - 1]
const FROM = [0, 1, 7, 64, 65_536, 100_000]

/** Word by word. */
function slowly(one: Int32Array, two: Int32Array, from: number, end: number): number {
  for (let word = from; word < end; word++) if (one[word] !== two[word]) return word
  return end
}

test("it finds each word that differs, wherever it begins", () => {
  const [one, two] = [new Int32Array(WORDS), new Int32Array(WORDS)]
  for (const place of PLACES) two[place] = 1
  for (const from of PLACES.concat(FROM))
    for (let at = from; at < WORDS; at = nextDifference(one, two, at, WORDS) + 1)
      expect(nextDifference(one, two, at, WORDS)).toBe(slowly(one, two, at, WORDS))
})

test("one word alone is found, and nothing from the end on", () => {
  const one = new Int32Array(WORDS)
  for (const place of PLACES) {
    const two = one.slice()
    two[place] = -1
    expect(nextDifference(one, two, 0, WORDS)).toBe(place)
    expect(nextDifference(one, two, 0, place)).toBe(place)
    expect(nextDifference(one, two, place + 1, WORDS)).toBe(WORDS)
  }
})

test("it begins in the middle of a table in shared memory", () => {
  const all = new Int32Array(new SharedArrayBuffer(4 * (WORDS + 3)))
  const table = all.subarray(3)
  const copy = table.slice()
  table[70_000] = 5
  expect(nextDifference(table, copy, 0, WORDS)).toBe(70_000)
})
