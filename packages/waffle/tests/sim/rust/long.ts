import { ordersOf, type Part, seedsOf } from "../long-run.ts"
import { lockLivesInRust, rustSearches, lockTurnsInRust } from "./suites.ts"

/** As for the core in TypeScript. */
const SEEDS = 100_000

export const rustParts: readonly Part[] = [ordersOf("the lock in-rust", rustSearches)].concat(
  seedsOf(lockTurnsInRust, SEEDS),
  seedsOf(lockLivesInRust, SEEDS),
)
