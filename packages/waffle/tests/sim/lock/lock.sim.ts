import { expect, test } from "bun:test"
import type { AnySuite } from "../engine.ts"
import { HANG_MS, testFaults, testSeeds } from "../seed-tests.ts"
import { lockLives } from "./lives/suite.ts"
import { ONLY_IN_ORDERS } from "./turns/faults.ts"
import { tryOrders } from "./turns/orders.ts"
import { lockTurns } from "./turns/suite.ts"

/** So many that a change of the kernel, which gives every seed another run, still leaves some for each rare state. */
const [TURNS, LIVES] = [1_000, 300] as const
/** Ten times as many as the rarest of these faults takes on average. */
const FAULT_SEEDS = 5_000
const faultsOf = ({ mutants }: AnySuite): readonly string[] =>
  mutants.map(({ name }) => name).filter((name) => name !== ONLY_IN_ORDERS)

testSeeds(lockTurns, TURNS)
testSeeds(lockLives, LIVES)
testFaults(lockTurns, faultsOf(lockTurns), FAULT_SEEDS)
testFaults(lockLives, faultsOf(lockLives), FAULT_SEEDS)

test(
  `an order of the lock finds ${ONLY_IN_ORDERS}`,
  async () => {
    const { failure } = await tryOrders("mark-taken-back", { mutant: ONLY_IN_ORDERS })
    const { caughtBy } = lockTurns.mutants.find(({ name }) => name === ONLY_IN_ORDERS)!
    expect(failure?.violation?.property).toBe(caughtBy)
  },
  HANG_MS,
)
