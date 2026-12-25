import { testOrders } from "../lock/order-tests.ts"
import { testFaults, testSeeds } from "../seed-tests.ts"
import { lockLivesInRust, rustSearches } from "./suites.ts"

/** As for the core in TypeScript. */
const [SEEDS, FAULT_SEEDS] = [500, 5_000] as const

testSeeds(lockLivesInRust, SEEDS)
testFaults(lockLivesInRust, undefined, FAULT_SEEDS)
for (const [name, search] of Object.entries(rustSearches)) testOrders(name, search)
