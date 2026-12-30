import { testFaults, testSeeds } from "../../seed-tests.ts"
import { rootSuite } from "./roots.ts"
import { turnSuites } from "./turns.ts"
import { testTurns } from "./turns-tests.ts"

testTurns(...turnSuites)
testSeeds(rootSuite, 100)
testFaults(rootSuite)
