import { faultsForSeeds, testFaultsInOrders, testOrders } from "../lock/order-tests.ts"
import { testFaults, testSeeds } from "../seed-tests.ts"
import { lockLivesInRust, lockSearchesInRust, lockTurnsInRust } from "./suites.ts"

/** As for the core in TypeScript. */
const [TURNS, LIVES, FAULT_SEEDS] = [1_000, 500, 5_000] as const
const suites = [lockTurnsInRust, lockLivesInRust]
/**
 * The first two need the same lists there. Seeds find the others too, but in their lists a Worker may also leave its lock to the page.
 */
const ONLY_IN_ORDERS = {
  "looked-at-then-taken-over": "last-win-in-rust",
  "told-to-stop-and-tidies-up-under-the-lock": "tidies-after-last-win-in-rust",
  "told-to-stop-and-keeps-the-lock-it-waited-for": "ends-after-stop-in-rust",
  "told-to-stop-and-wins-the-lock-again": "ends-after-stop-in-rust",
  "told-to-stop-and-takes-the-lock-at-its-end": "last-win-in-rust",
} as const

/** One seed in about two thousand finds this one, and here is the first. */
const [RARE, RARE_FROM] = ["given-back-once", 1_838] as const

testSeeds(lockTurnsInRust, TURNS)
testSeeds(lockLivesInRust, LIVES)
for (const suite of suites) {
  const others = faultsForSeeds(suite, ONLY_IN_ORDERS).filter((name) => name !== RARE)
  testFaults(suite, others, FAULT_SEEDS)
}
testFaults(lockLivesInRust, [RARE], FAULT_SEEDS, RARE_FROM)
testFaultsInOrders(ONLY_IN_ORDERS, lockSearchesInRust, suites)

/** One has a few thousand, the other a few hundred. The long run has the others. */
for (const name of ["last-win-in-rust", "ends-after-stop-in-rust"] as const)
  testOrders(name, lockSearchesInRust[name])
