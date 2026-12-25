import type { AnySuite } from "../engine.ts"
import { testFaults, testSeeds } from "../seed-tests.ts"
import { lockLives } from "./lives/suite.ts"
import { testFaultsInOrders, testOrders } from "./order-tests.ts"
import { ONLY_IN_ORDERS, searches, searchNamed } from "./searches.ts"
import { lockSuites } from "./suites.ts"
import { lockTurns } from "./turns/suite.ts"

/** So many that a change of the kernel, which gives every seed another run, still leaves some for each rare state. */
const [TURNS, LIVES] = [1_000, 500] as const
/** About nine times as many as the rarest of these faults takes on average. */
const FAULT_SEEDS = 5_000
const faultsOf = ({ mutants }: AnySuite): readonly string[] =>
  mutants.map(({ name }) => name).filter((name) => !(name in ONLY_IN_ORDERS))

testSeeds(lockTurns, TURNS)
testSeeds(lockLives, LIVES)
testFaults(lockTurns, faultsOf(lockTurns), FAULT_SEEDS)
testFaults(lockLives, faultsOf(lockLives), FAULT_SEEDS)

for (const [name, search] of Object.entries(searches)) {
  const faults = Object.keys(ONLY_IN_ORDERS).filter((fault) => ONLY_IN_ORDERS[fault] === name)
  const suite = lockSuites.find((one) => one.name === search.suite)!
  if (faults.length > 0) testFaultsInOrders(name, search, suite, faults)
}
/** It has only a few hundred. */
const SHORT_LIST = "last-win"
testOrders(SHORT_LIST, searchNamed(SHORT_LIST))
