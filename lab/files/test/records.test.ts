import { expect, test } from "bun:test"
import { everyFresh, PlacedRun, Record, Words } from "../src/shared/records.ts"

test("nothing is lost when the list of records grows, wherever that happens", () => {
  for (const before of [0, 1, 2, 3, 1016, 1017, 1018, 1019, 1020]) {
    const out = new Words()
    for (let i = 0; i < before; i++) out.push(Record.DROP, i)
    const placed = new PlacedRun(out, Record.FRESH)
    // Every fifth page starts a new run.
    for (let i = 0; i < 5000; i++) placed.add(3, i + Math.floor(i / 5), 100 + i, 7 * i + 1)
    const words = out.taken()
    for (let i = 0; i < before; i++) expect([words[2 * i], words[2 * i + 1]]).toEqual([Record.DROP, i])
    let seen = 0
    const whole = everyFresh(words, (block, count, sums) => {
      expect(block).toBe(100 + seen)
      const right = sums.every((sum, i) => sum === 7 * (seen + i) + 1)
      seen += count
      return right
    })
    expect([whole, seen]).toEqual([true, 5000])
  }
})
