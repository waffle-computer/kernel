import { testFaults, testSeeds } from "../../seed-tests.ts"
import { lateSuites } from "./late.ts"

const SEEDS = 60
const [late, again, ends] = lateSuites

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
