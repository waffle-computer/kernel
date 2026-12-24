import { join } from "node:path"
import type { Suite } from "../engine.ts"
import { faultIn, listOf, type Part, seedsOf } from "../long-run.ts"
import { leftOutSuite } from "./search/fixed.ts"
import { lateSuites } from "./search/late.ts"
import { rootSuite } from "./search/roots.ts"
import { turnSuites } from "./search/turns.ts"
import { diskSuite, orderSuite, promptSuite, tornSuites } from "./suite.ts"

const [LATE, TURNS, ROOTS, LEFT_OUT] = [1_000, 2_000, 5_000, 2_000] as const
const [VOLUME, ORDER] = [6_000, 2_000] as const
/** About ten times as many as it takes on average. */
const FAULT_SEEDS = 2_000

const SWEEP = join(import.meta.dir, "sweep.ts")
const TORN_PAIRS = join(import.meta.dir, "torn-pairs.ts")

const seeds = (suites: readonly Suite[], count: number): readonly Part[] =>
  suites.map((suite) => seedsOf(suite, count))

/** All that takes too long for every change. The quickest comes first, and the whole is about five hours for one process. */
export const diskParts: readonly Part[] = seeds(lateSuites, LATE).concat(
  seeds(turnSuites, TURNS),
  seedsOf(rootSuite, ROOTS),
  seedsOf(leftOutSuite, LEFT_OUT),
  faultIn(lateSuites[0], "freed-block-waits-for-one-flush-less", FAULT_SEEDS),
  faultIn(lateSuites[2], "left-out-commits-come-back", FAULT_SEEDS),
  seedsOf(diskSuite, VOLUME),
  seedsOf(promptSuite, VOLUME),
  seeds(tornSuites, VOLUME),
  seedsOf(orderSuite, ORDER),
  listOf("pairs of torn root records", TORN_PAIRS),
  listOf("refused writes and torn root records", TORN_PAIRS, "--refused"),
  listOf("a stop at every step of every case, up to 100 of each", SWEEP),
)
