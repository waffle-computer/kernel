import { testSeeds } from "./seed-tests.ts"
import { orderSuite } from "./suite.ts"

const SEEDS = 50
testSeeds(orderSuite, SEEDS)
