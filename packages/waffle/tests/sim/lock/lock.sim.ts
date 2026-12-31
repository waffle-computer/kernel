import { testFaults, testSeeds } from "../seed-tests.ts"
import { lockLives } from "./lives/suite.ts"
import { faultsForSeeds, testFaultsInOrders, testOrders } from "./order-tests.ts"
import { lockSearches, ONLY_IN_ORDERS } from "./searches.ts"
import { lockSuites } from "./suites.ts"
import { lockTurns } from "./turns/suite.ts"

/** So many that a change of the kernel, which gives every seed another run, still leaves some for each rare state. */
const [TURNS, LIVES] = [1_000, 500] as const
/** About nine times as many as the rarest of these faults takes on average. */
const FAULT_SEEDS = 5_000

testSeeds(lockTurns, TURNS)
testSeeds(lockLives, LIVES)
for (const suite of lockSuites)
  testFaults(suite, faultsForSeeds(suite, ONLY_IN_ORDERS), FAULT_SEEDS)
testFaultsInOrders(ONLY_IN_ORDERS, lockSearches, lockSuites)

/** They have only a few hundred at most. */
const SHORT_LISTS = [
  "last-win",
  "page-gets-the-lock-late",
  "retired-writer",
  "owner-of-the-lock-tidies-up",
] as const
for (const name of SHORT_LISTS) testOrders(name, lockSearches[name])
