import { testFaults, testSeeds } from "../../seed-tests.ts"
import type { Suite } from "../../engine.ts"

export function testLate(late: Suite, again: Suite, ends: Suite): void {
  const SEEDS = 60

  testSeeds(late, SEEDS)
  testSeeds(again, SEEDS)
  testSeeds(ends, SEEDS)
  testFaults(late, [
    "freed-block-used-at-once",
    "both-root-records-at-once",
    "last-word-of-a-page-is-lost",
  ])
  testFaults(ends, ["goes-on-at-once-after-a-power-cut"])
  // One seed in sixty finds it, and this is the first one.
  testFaults(ends, ["gap-is-forgotten-after-a-second-power-cut"], 1_000, 160)
}
export function testFull(full: Suite, fullEnds: Suite): void {
  const SEEDS = 30
  testSeeds(full, SEEDS)
  testSeeds(fullEnds, SEEDS)
  testFaults(fullEnds, ["freed-block-used-at-once"])
}
