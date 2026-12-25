import { faultsForSeeds, testFaultsInOrders, testOrders } from "../lock/order-tests.ts"
import { testFaults, testSeeds } from "../seed-tests.ts"
import { lockLivesInRust, lockSearchesInRust, lockTurnsInRust } from "./suites.ts"

/** As for the core in TypeScript. */
const [TURNS, LIVES, FAULT_SEEDS] = [1_000, 500, 5_000] as const
const suites = [lockTurnsInRust, lockLivesInRust]
/** The same faults need the same lists there. */
const ONLY_IN_ORDERS = {
  "told-to-stop-and-tidies-up-under-the-lock": "tidies-after-last-win-in-rust",
  "freed-for-a-stopped-one-and-nobody-told": "last-win-in-rust",
} as const

testSeeds(lockTurnsInRust, TURNS)
testSeeds(lockLivesInRust, LIVES)
for (const suite of suites) testFaults(suite, faultsForSeeds(suite, ONLY_IN_ORDERS), FAULT_SEEDS)
testFaultsInOrders(ONLY_IN_ORDERS, lockSearchesInRust, suites)

/** It has only a few hundred. The long run has the others. */
const SHORT_LIST = "last-win-in-rust"
testOrders(SHORT_LIST, lockSearchesInRust[SHORT_LIST])
