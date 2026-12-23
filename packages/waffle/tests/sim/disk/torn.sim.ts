import { testSeeds } from "./seed-tests.ts"
import { tornSuites } from "./suite.ts"

const SEEDS = 60
for (const suite of tornSuites) testSeeds(suite, SEEDS)
