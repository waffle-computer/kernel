import { testFaults, testSeeds } from "../seed-tests.ts"
import { lateSuites } from "./late.ts"

const SEEDS = 30
const [, , , full, fullEnds] = lateSuites

testSeeds(full, SEEDS)
testSeeds(fullEnds, SEEDS)
// With room for more, a freed block is seldom used again so soon.
testFaults(fullEnds, ["blocks-wait-one-flush-less-after-a-mount"])
