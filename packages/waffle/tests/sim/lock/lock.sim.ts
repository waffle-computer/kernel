import { expect, test } from "bun:test"
import type { AnySuite } from "../engine.ts"
import { HANG_MS, testFaults, testSeeds } from "../seed-tests.ts"
import { RARE_IN_LIVES, RARE_IN_TURNS } from "./long.ts"
import { lockLives } from "./lives/suite.ts"
import { ONLY_IN_ORDERS } from "./turns/faults.ts"
import { tryOrders } from "./turns/orders.ts"
import { lockTurns } from "./turns/suite.ts"

/** So many that a change of the kernel, which gives every seed another run, still leaves some for each rare state. */
const [TURNS, LIVES] = [1_000, 300] as const
const faultsBut = ({ mutants }: AnySuite, rare: readonly string[]): readonly string[] =>
  mutants.map(({ name }) => name).filter((name) => !rare.includes(name))

testSeeds(lockTurns, TURNS)
testSeeds(lockLives, LIVES)
testFaults(lockTurns, faultsBut(lockTurns, RARE_IN_TURNS.concat(ONLY_IN_ORDERS)))
testFaults(lockLives, faultsBut(lockLives, RARE_IN_LIVES))

test(
  `an order of the lock finds ${ONLY_IN_ORDERS}`,
  async () => {
    const { failure } = await tryOrders("mark-taken-back", { mutant: ONLY_IN_ORDERS })
    const { caughtBy } = lockTurns.mutants.find(({ name }) => name === ONLY_IN_ORDERS)!
    expect(failure?.violation?.property).toBe(caughtBy)
  },
  HANG_MS,
)
