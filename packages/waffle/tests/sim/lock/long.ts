import { ordersOf, type Part, seedsOf } from "../long-run.ts"
import { lockLives } from "./lives/suite.ts"
import { lockSearches } from "./searches.ts"
import { lockTurns } from "./turns/suite.ts"

const SEEDS = 100_000

export const lockParts: readonly Part[] = [ordersOf("the lock", lockSearches)].concat(
  seedsOf(lockTurns, SEEDS),
  seedsOf(lockLives, SEEDS),
)
