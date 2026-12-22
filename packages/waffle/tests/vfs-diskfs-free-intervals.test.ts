import { describe, expect, test } from "bun:test"
import { insertFreeInterval } from "../vfs/diskfs/allocator.js"
import type { FreeIntervalRecord } from "../vfs/diskfs/codec.js"
import { BLOCKS_PER_EXTENT, unpackPbn } from "../vfs/diskfs/format.js"

const EXTENT_BLOCKS = BigInt(BLOCKS_PER_EXTENT)

/** A repeatable sequence of integers in `[0, below)`. */
function sequence(seed: number): (below: number) => number {
  let state = seed
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0
    return Math.floor((state / 2 ** 32) * below)
  }
}

/** The longest runs of consecutive blocks inside each extent, worked out from the blocks themselves. */
function runsOf(blocks: ReadonlySet<bigint>): FreeIntervalRecord[] {
  const runs: { startPbn: bigint; blockCount: bigint }[] = []
  for (const pbn of Array.from(blocks).toSorted((a, b) => Number(a - b))) {
    const last = runs.at(-1)
    const continues =
      last !== undefined &&
      last.startPbn + last.blockCount === pbn &&
      unpackPbn(last.startPbn).extent === unpackPbn(pbn).extent
    if (continues) last.blockCount++
    else runs.push({ startPbn: pbn, blockCount: 1n })
  }
  return runs
}

/** Counts how often anything looks at where a run starts. */
function countedRuns(count: number): { runs: FreeIntervalRecord[]; reads: () => number } {
  let reads = 0
  const runs = Array.from({ length: count }, (_, index) => ({
    get startPbn() {
      reads++
      return BigInt(index * 4)
    },
    blockCount: 1n,
  }))
  return { runs, reads: () => reads }
}

describe("free intervals", () => {
  test("random inserts leave the same runs as marking each block free", () => {
    for (let seed = 1; seed <= 60; seed++) {
      const random = sequence(seed)
      const free = new Set<bigint>()
      const runs: FreeIntervalRecord[] = []
      for (let step = 0; step < 80; step++) {
        // Close to where two extents meet, so runs often touch across the boundary.
        const start = EXTENT_BLOCKS * BigInt(1 + random(2)) - 60n + BigInt(random(120))
        const room = Number(EXTENT_BLOCKS - (start % EXTENT_BLOCKS))
        const count = BigInt(Math.min(room, 1 + random(6)))
        const before = free.size
        for (let block = 0n; block < count; block++) free.add(start + block)
        expect(insertFreeInterval(runs, start, count)).toBe(BigInt(free.size - before))
        expect(runs).toEqual(runsOf(free))
      }
    }
  })

  test("a run that fills the gap between two joins them, and an empty one changes nothing", () => {
    const runs = [
      { startPbn: 10n, blockCount: 2n },
      { startPbn: 15n, blockCount: 1n },
    ]
    expect(insertFreeInterval(runs, 13n, 0n)).toBe(0n)
    expect(runs).toHaveLength(2)
    expect(insertFreeInterval(runs, 12n, 3n)).toBe(3n)
    expect(runs).toEqual([{ startPbn: 10n, blockCount: 6n }])
  })

  test("finding the place looks at a few runs, however many there are", () => {
    const COUNT = 4096
    // Halving looks at one run per doubling, then at the neighbors it might join.
    const mostReads = 2 * Math.log2(COUNT) + 16
    for (const place of [0, 1, COUNT / 2, COUNT - 2, COUNT - 1]) {
      const { runs, reads } = countedRuns(COUNT)
      expect(insertFreeInterval(runs, BigInt(place * 4 + 2), 1n)).toBe(1n)
      expect(reads()).toBeLessThanOrEqual(mostReads)
    }
  })
})
