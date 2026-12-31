import { faultsForSeeds, testFaultsInOrders, testOrders } from "../lock/order-tests.ts"
import { testFaults, testSeeds } from "../seed-tests.ts"
import { lockLivesInRust, lockSearchesInRust, lockTurnsInRust } from "./suites.ts"

/** As for the core in TypeScript. */
const [TURNS, LIVES, FAULT_SEEDS] = [1_000, 500, 5_000] as const
const suites = [lockTurnsInRust, lockLivesInRust]
/**
 * Seeds seldom find the first fault. The middle faults need the same lists as in TypeScript.
 * Seeds also find the two after them, but their list lets a Worker leave its lock to the page. For the last two the page has to
 * wait for the lock in vain at first.
 */
const ONLY_IN_ORDERS = {
  "given-back-once": "owner-of-the-lock-dies-in-rust",
  "freed-for-a-stopped-one-and-nobody-told": "last-win-in-rust",
  "freed-for-a-stopped-one-and-nobody-woken": "last-win-in-rust",
  "looked-at-then-taken-over": "last-win-in-rust",
  "told-to-stop-and-tidies-up-under-the-lock": "tidies-after-last-win-in-rust",
  "told-to-stop-and-takes-the-lock-at-its-end": "last-win-in-rust",
  "told-to-stop-and-keeps-the-lock-it-waited-for": "ends-after-stop-in-rust",
  "told-to-stop-and-wins-the-lock-again": "ends-after-stop-in-rust",
  "given-up-without-a-second-wait": "page-gets-the-lock-late-in-rust",
  "given-up-and-nothing-inherited": "page-gets-the-lock-late-in-rust",
} as const

testSeeds(lockTurnsInRust, TURNS)
testSeeds(lockLivesInRust, LIVES)
for (const suite of suites) testFaults(suite, faultsForSeeds(suite, ONLY_IN_ORDERS), FAULT_SEEDS)
testFaultsInOrders(ONLY_IN_ORDERS, lockSearchesInRust, suites)

/** One has a few thousand, the others a few hundred at most. The long run has the rest. */
const SHORT_LISTS = [
  "last-win-in-rust",
  "page-gets-the-lock-late-in-rust",
  "retired-writer-in-rust",
  "ends-after-stop-in-rust",
  "owner-of-the-lock-dies-in-rust",
  "owner-of-the-lock-tidies-up-in-rust",
] as const
for (const name of SHORT_LISTS) testOrders(name, lockSearchesInRust[name])
