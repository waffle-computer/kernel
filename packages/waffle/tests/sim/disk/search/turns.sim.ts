import { testFaults, testSeeds } from "../seed-tests.ts"
import { rootSuite } from "./roots.ts"
import { turnSuites } from "./turns.ts"

const SEEDS = 100
const [turns, late, young] = turnSuites

testSeeds(turns, SEEDS)
testSeeds(late, SEEDS)
testSeeds(young, SEEDS)
testFaults(turns, ["reader-writes-its-mark", "mark-kept-after-opening"])
testFaults(late, ["sync-without-a-mark"])
testSeeds(rootSuite, SEEDS)
testFaults(rootSuite)
