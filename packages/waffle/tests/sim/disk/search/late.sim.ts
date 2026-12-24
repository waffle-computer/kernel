import { testFaults, testSeeds } from "../seed-tests.ts"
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
testFaults(ends, [
  "gap-is-forgotten-after-a-second-power-cut",
  "goes-on-at-once-after-a-power-cut",
  "blocks-wait-one-flush-less-after-a-mount",
])
