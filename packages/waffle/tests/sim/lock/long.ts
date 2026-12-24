import { join } from "node:path"
import { listOf, type Part, seedsOf } from "../long-run.ts"
import { lockLives } from "./lives/suite.ts"
import { lockTurns } from "./turns/suite.ts"

const SEEDS = 100_000
const TRY_ORDERS = join(import.meta.dir, "turns", "try-orders.ts")

export const lockParts: readonly Part[] = [listOf("orders of the lock", TRY_ORDERS)].concat(
  seedsOf(lockTurns, SEEDS),
  seedsOf(lockLives, SEEDS),
)
