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

/** The fixed lists on one core, by the programs in `folder`. No name has a comma, because `--only` takes several. */
export function fixedLists(folder: string, suffix = ""): readonly Part[] {
  const [sweep, tornPairs] = [join(folder, "sweep.ts"), join(folder, "torn-pairs.ts")]
  return [
    listOf(`pairs of torn root records${suffix}`, tornPairs),
    listOf(`refused writes and torn root records${suffix}`, tornPairs, "--refused"),
    listOf(`a stop at every step of every case up to 100 of each${suffix}`, sweep),
  ]
}

const seeds = (suites: readonly Suite[], count: number): readonly Part[] =>
  suites.map((suite) => seedsOf(suite, count))

/** The same histories, including the two faults too rare for the short seed ranges. */
export function searchParts(
  late: readonly [Suite, Suite, Suite, Suite, Suite],
  turns: readonly Suite[],
  leftOut: Suite,
): readonly Part[] {
  return seeds(late, LATE).concat(
    seeds(turns, TURNS),
    seedsOf(leftOut, LEFT_OUT),
    faultIn(late[0], "freed-block-waits-for-one-flush-less", FAULT_SEEDS),
    faultIn(late[2], "left-out-commits-come-back", FAULT_SEEDS),
  )
}

/** All that takes too long for every change. */
export const diskParts = searchParts(lateSuites, turnSuites, leftOutSuite).concat(
  seedsOf(rootSuite, ROOTS),
  seedsOf(diskSuite, VOLUME),
  seedsOf(promptSuite, VOLUME),
  seeds(tornSuites, VOLUME),
  seedsOf(orderSuite, ORDER),
  fixedLists(import.meta.dir),
)
