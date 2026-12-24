import { join } from "node:path"
import { faultIn, listOf, type Part, seedsOf } from "../long-run.ts"
import { lockLives } from "./lives/suite.ts"
import { lockTurns } from "./turns/suite.ts"

const SEEDS = 100_000
const FAULT_SEEDS = 20_000
const TRY_ORDERS = join(import.meta.dir, "turns", "try-orders.ts")
/** Faults that take too many seeds for every change. */
export const RARE_IN_TURNS: readonly string[] = ["turn-before-its-sleep-forgotten"]
export const RARE_IN_LIVES: readonly string[] = [
  "looked-at-then-taken-over",
  "freed-for-a-stopped-one-and-nobody-told",
]

export const lockParts: readonly Part[] = [listOf("orders of the lock", TRY_ORDERS)].concat(
  RARE_IN_TURNS.map((name) => faultIn(lockTurns, name, FAULT_SEEDS)),
  RARE_IN_LIVES.map((name) => faultIn(lockLives, name, FAULT_SEEDS)),
  seedsOf(lockTurns, SEEDS),
  seedsOf(lockLives, SEEDS),
)
