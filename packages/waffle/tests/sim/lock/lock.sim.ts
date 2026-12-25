import { expect, test } from "bun:test"
import type { AnySuite } from "../engine.ts"
import { HANG_MS, testFaults, testSeeds } from "../seed-tests.ts"
import { lockLives } from "./lives/suite.ts"
import { ONLY_IN_ORDERS, searchNamed } from "./searches.ts"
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

const caughtBy = new Map(
  lockSuites.flatMap(({ mutants }) => mutants.map((fault) => [fault.name, fault.caughtBy])),
)
test.each(Object.entries(ONLY_IN_ORDERS))(
  "an order of the lock finds %s",
  async (mutant, name) => {
    const { runs, failure } = await searchNamed(name).tryAll({ mutant })
    console.log(`${name} finds ${mutant} with order ${runs}`)
    expect(failure?.violation?.property).toBe(caughtBy.get(mutant)!)
  },
  HANG_MS,
)
/** It has only a few hundred. */
const SHORT_LIST = "last-win"
test(
  `the lock is right in every order of ${SHORT_LIST}`,
  async () => {
    const { runs, isWhole, failure, missing } = await searchNamed(SHORT_LIST).tryAll()
    console.log(`${SHORT_LIST}: ${runs} orders`)
    expect(failure?.violation).toBeUndefined()
    expect(isWhole).toBe(true)
    expect(missing).toEqual([])
  },
  HANG_MS,
)
