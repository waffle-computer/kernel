import { testFaults, testSeeds } from "../seed-tests.ts"
import { LEFT_FOR_GOOD } from "./lives/rules.ts"
import { lockLives } from "./lives/suite.ts"
import { faultsForSeeds, testFaultsInOrders, testOrders, testStory } from "./order-tests.ts"
import { lockSearches, ONLY_IN_ORDERS } from "./searches.ts"
import { lockSuites } from "./suites.ts"
import { lockTurns } from "./turns/suite.ts"

/** So many that a change of the kernel, which gives every seed another run, still leaves some for each rare state. */
const [TURNS, LIVES] = [1_000, 500] as const
/** Hardly any seed comes to that: two of about 30,000 did. 952745 is the other one. */
const LEAVES_IT_FOR_GOOD = 901_521
/** About nine times as many as the rarest of these faults takes on average. */
const FAULT_SEEDS = 5_000

testSeeds(lockTurns, TURNS)
testSeeds(lockLives, LIVES)
testStory(lockLives, LEAVES_IT_FOR_GOOD, LEFT_FOR_GOOD)
for (const suite of lockSuites)
  testFaults(suite, faultsForSeeds(suite, ONLY_IN_ORDERS), FAULT_SEEDS)
testFaultsInOrders(ONLY_IN_ORDERS, lockSearches, lockSuites)

/** It has only a few hundred. */
const SHORT_LIST = "last-win"
testOrders(SHORT_LIST, lockSearches[SHORT_LIST])
