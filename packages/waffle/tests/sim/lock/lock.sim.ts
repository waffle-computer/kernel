import { testFaults, testSeeds } from "../seed-tests.ts"
import { lockLives } from "./lives/suite.ts"
import { faultsForSeeds, testFaultsInOrders, testOrders } from "./order-tests.ts"
import { ONLY_IN_ORDERS, searches, searchNamed } from "./searches.ts"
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
testFaultsInOrders(ONLY_IN_ORDERS, searches, lockSuites)

/** It has only a few hundred. */
const SHORT_LIST = "last-win"
testOrders(SHORT_LIST, searchNamed(SHORT_LIST))
