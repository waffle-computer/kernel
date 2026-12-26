import { faultsForSeeds, testFaultsInOrders, testOrders } from "../lock/order-tests.ts"
import { testFaults, testSeeds } from "../seed-tests.ts"
import { lockLivesInRust, lockSearchesInRust, lockTurnsInRust } from "./suites.ts"

/** As for the core in TypeScript. */
const [TURNS, LIVES, FAULT_SEEDS] = [1_000, 500, 5_000] as const
const suites = [lockTurnsInRust, lockLivesInRust]
/** The same faults need the same lists there, and one more has a list because seeds seldom find it. */
const ONLY_IN_ORDERS = {
  "given-back-once": "owner-of-the-lock-dies-in-rust",
  "looked-at-then-taken-over": "last-win-in-rust",
  "told-to-stop-and-tidies-up-under-the-lock": "tidies-after-last-win-in-rust",
} as const

testSeeds(lockTurnsInRust, TURNS)
testSeeds(lockLivesInRust, LIVES)
for (const suite of suites) testFaults(suite, faultsForSeeds(suite, ONLY_IN_ORDERS), FAULT_SEEDS)
testFaultsInOrders(ONLY_IN_ORDERS, lockSearchesInRust, suites)

/** The long run has the others. */
const SHORT_LISTS = ["last-win-in-rust", "owner-of-the-lock-dies-in-rust"] as const
for (const name of SHORT_LISTS) testOrders(name, lockSearchesInRust[name])
