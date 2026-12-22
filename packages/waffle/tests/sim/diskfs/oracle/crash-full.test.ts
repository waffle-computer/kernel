import { expect, test } from "bun:test"
import { crashEverywhere } from "./crash-everywhere.js"

const SEEDS = 100
const SEEDS_PER_TEST = 10

const firstSeeds = Array.from(
  { length: SEEDS / SEEDS_PER_TEST },
  (_, group) => 3000 + group * SEEDS_PER_TEST,
)

test.each(firstSeeds)(
  "a crash at every step on a volume that is nearly full, from seed %d",
  async (first) => {
    let mounted = 0
    for (let seed = first; seed < first + SEEDS_PER_TEST; seed++) {
      const { findings, mounts } = await crashEverywhere({ seed, operations: 30, maxBlocks: 130n })
      expect(findings).toEqual([])
      mounted += mounts
    }
    expect(mounted).toBeGreaterThan(0)
  },
)
