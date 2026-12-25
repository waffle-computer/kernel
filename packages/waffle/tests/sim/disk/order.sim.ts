import { testSeeds } from "../seed-tests.ts"
import { orderSuite } from "./suite.ts"

const SEEDS = 30
testSeeds(orderSuite, SEEDS)
