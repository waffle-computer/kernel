import { join } from "node:path"
import type { Suite } from "../engine.ts"
import { faultIn, listOf, ordersOf, type Part, seedsOf } from "../long-run.ts"
import { diskInRust, orderInRust, promptInRust, tornInRust } from "./disk-suites.ts"
import { lateInRust, leftOutInRust, namesInRust, turnsInRust } from "./search-suites.ts"
import {
  diskRestInRust,
  diskRestSearchesInRust,
  lockLivesInRust,
  lockSearchesInRust,
  lockTurnsInRust,
  partSearchesInRust,
  partSuitesInRust,
} from "./suites.ts"

const [LOCK_SEEDS, PART_SEEDS] = [100_000, 50_000] as const
const [VOLUME_SEEDS, ORDER_SEEDS] = [6_000, 2_000] as const
const [LATE_SEEDS, TURN_SEEDS, LEFT_OUT_SEEDS, NAMES_SEEDS] = [1_000, 2_000, 2_000, 2_000] as const
/** About ten times as many as it takes on average. */
const FAULT_SEEDS = 2_000

const SWEEP = join(import.meta.dir, "sweep.ts")
const TORN_PAIRS = join(import.meta.dir, "torn-pairs.ts")
/** No name has a comma, because `--only` takes several. */
const fixedLists: readonly Part[] = [
  listOf("pairs of torn root records in-rust", TORN_PAIRS),
  listOf("refused writes and torn root records in-rust", TORN_PAIRS, "--refused"),
  listOf("a stop at every step of every case up to 100 of each in-rust", SWEEP),
]

const seeds = (suites: readonly Suite[], count: number): readonly Part[] =>
  suites.map((suite) => seedsOf(suite, count))

/** The histories of the searches, with the two faults that are too rare for the short seed ranges. */
const searchParts = seeds(lateInRust, LATE_SEEDS).concat(
  seeds(turnsInRust, TURN_SEEDS),
  seedsOf(leftOutInRust, LEFT_OUT_SEEDS),
  seedsOf(namesInRust, NAMES_SEEDS),
  faultIn(lateInRust[0], "freed-block-waits-for-one-flush-less", FAULT_SEEDS),
  faultIn(lateInRust[2], "left-out-commits-come-back", FAULT_SEEDS),
)

/** All that takes too long for every change. */
export const rustParts: readonly Part[] = [
  ordersOf("the lock in-rust", lockSearchesInRust),
  ordersOf("the parts in-rust", partSearchesInRust),
  ordersOf("the disk at rest in-rust", diskRestSearchesInRust),
].concat(
  seedsOf(lockTurnsInRust, LOCK_SEEDS),
  seedsOf(lockLivesInRust, LOCK_SEEDS),
  partSuitesInRust.map((suite) => seedsOf(suite, PART_SEEDS)),
  seedsOf(diskRestInRust, PART_SEEDS),
  searchParts,
  seedsOf(diskInRust, VOLUME_SEEDS),
  seedsOf(promptInRust, VOLUME_SEEDS),
  seeds(tornInRust, VOLUME_SEEDS),
  seedsOf(orderInRust, ORDER_SEEDS),
  fixedLists,
)
