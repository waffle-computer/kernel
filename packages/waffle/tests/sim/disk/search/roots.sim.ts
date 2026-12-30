import { testFaults, testSeeds } from "../../seed-tests.ts"
import { rootSuite } from "./roots.ts"

testSeeds(rootSuite, 100)
testFaults(rootSuite)
