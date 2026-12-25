import { ordersOf, type Part, seedsOf } from "../long-run.ts"
import {
  epollInRust,
  fastCallsInRust,
  fileLocksInRust,
  lockLivesInRust,
  lockSearchesInRust,
  lockTurnsInRust,
  maskInRust,
  partSearchesInRust,
  pipeInRust,
  terminalInRust,
} from "./suites.ts"

/** As for the core in TypeScript. */
const [LOCK_SEEDS, PART_SEEDS] = [100_000, 50_000] as const

export const rustParts: readonly Part[] = [
  ordersOf("the lock in-rust", lockSearchesInRust),
  ordersOf("the parts in-rust", partSearchesInRust),
].concat(
  seedsOf(lockTurnsInRust, LOCK_SEEDS),
  seedsOf(lockLivesInRust, LOCK_SEEDS),
  seedsOf(maskInRust, PART_SEEDS),
  seedsOf(fastCallsInRust, PART_SEEDS),
  seedsOf(pipeInRust, PART_SEEDS),
  seedsOf(epollInRust, PART_SEEDS),
  seedsOf(fileLocksInRust, PART_SEEDS),
  seedsOf(terminalInRust, PART_SEEDS),
)
