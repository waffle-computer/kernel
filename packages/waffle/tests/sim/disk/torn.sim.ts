import { testFaults, testSeeds } from "../seed-tests.ts"
import { tornSuites } from "./suite.ts"

const SEEDS = 60
const [torn] = tornSuites
for (const suite of tornSuites) testSeeds(suite, SEEDS)
testFaults(torn, ["own-record-counts-as-a-strange-one"])
