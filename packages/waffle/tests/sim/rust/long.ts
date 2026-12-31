import { fixedLists, searchParts } from "../disk/long.ts"
import { lateInRust, leftOutInRust, turnsInRust } from "./search-suites.ts"
import { ordersOf, type Part, seedsOf } from "../long-run.ts"
import { diskInRust, orderInRust, promptInRust, tornInRust } from "./disk-suites.ts"
import {
  lockLivesInRust,
  lockSearchesInRust,
  lockTurnsInRust,
  partSearchesInRust,
  partSuitesInRust,
} from "./suites.ts"

/** As for the core in TypeScript. */
const [LOCK_SEEDS, PART_SEEDS] = [100_000, 50_000] as const
const [VOLUME_SEEDS, ORDER_SEEDS] = [6_000, 2_000] as const

export const rustParts: readonly Part[] = [
  ordersOf("the lock in-rust", lockSearchesInRust),
  ordersOf("the parts in-rust", partSearchesInRust),
].concat(
  seedsOf(lockTurnsInRust, LOCK_SEEDS),
  seedsOf(lockLivesInRust, LOCK_SEEDS),
  partSuitesInRust.map((suite) => seedsOf(suite, PART_SEEDS)),
  searchParts(lateInRust, turnsInRust, leftOutInRust),
  seedsOf(diskInRust, VOLUME_SEEDS),
  seedsOf(promptInRust, VOLUME_SEEDS),
  tornInRust.map((suite) => seedsOf(suite, VOLUME_SEEDS)),
  seedsOf(orderInRust, ORDER_SEEDS),
  fixedLists(import.meta.dir, " in-rust"),
)
