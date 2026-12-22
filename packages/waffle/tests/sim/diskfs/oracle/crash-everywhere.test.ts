import { expect, test } from "bun:test"
import { crashEverywhere, type CrashRunOptions } from "./crash-everywhere.js"

const SEEDS_PER_TEST = 5

/** The simulator's `diskfs` suite searches the same volumes with overlapping work and many seeds. */
const volumes: readonly (readonly [string, number, Partial<CrashRunOptions>])[] = [
  ["a disk that never fails", 1000, {}],
  ["a disk that never fails", 1005, {}],
  ["a disk that fails now and then", 2000, { faultEvery: 60 }],
  ["a disk that fails now and then", 2005, { faultEvery: 60 }],
  ["a volume that is nearly full", 3000, { maxBlocks: 130n }],
  ["a volume that is nearly full", 3005, { maxBlocks: 130n }],
]

test.each(volumes)("a crash at every step on %s, from seed %d", async (_name, first, options) => {
  let mounted = 0
  for (let seed = first; seed < first + SEEDS_PER_TEST; seed++) {
    const { findings, mounts } = await crashEverywhere({ seed, operations: 30, ...options })
    expect(findings).toEqual([])
    mounted += mounts
  }
  expect(mounted).toBeGreaterThan(0)
})
