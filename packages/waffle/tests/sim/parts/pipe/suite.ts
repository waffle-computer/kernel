/** Pipes of all sizes, with many free blocks for them and with none. */
import { join } from "node:path"
import { type Dice, type Recipe, ThreadProperty } from "../../engine.ts"
import { KEPT_BLOCKS, PIPE_BUF } from "../../../../kernel/tables/layout.ts"
import { CHANGES, checks } from "../../lock/changes.ts"
import { AT } from "../../lock/tables.ts"
import { PartProperty } from "../rules.ts"
import { BEGAN_ANEW } from "./beginnings.ts"
import { actorsOf, type PipePlan, readerOf } from "./plan.ts"
import { PipeMoment, PipeProperty } from "./rules.ts"

/** Around the sizes at which a pipe does something else: a write that goes in as a whole, and one that fills its small ring or its block. */
const WRITES = [1, 100, PIPE_BUF - 1, PIPE_BUF, PIPE_BUF + 1, 20_000, 65_536, 70_000] as const
const READS = [1000, PIPE_BUF, 20_000, 65_536, 100_000] as const
/** Many, the last one that a pipe may have, one that is kept for others, and none. */
const FREE = [AT.blocks, KEPT_BLOCKS + 1, KEPT_BLOCKS + 1, KEPT_BLOCKS, 1, 0] as const
/** How often a reader reads before it goes away. Most of them read until the end. */
const LEAVES_AFTER = [undefined, undefined, undefined, 0, 1, 3] as const
const [MOST_WRITERS, MOST_READERS, MOST_WRITES] = [2, 2, 4] as const

const list = <T>(count: number, one: () => T): T[] => Array.from({ length: count }, one)
const writesOf = (dice: Dice): number[] =>
  list(dice.between(1, MOST_WRITES), () => dice.pick(WRITES))

function* smaller(plan: PipePlan): Generator<PipePlan> {
  const { writes, reads, free, borrows, leavesAfter, ends, pageReads } = plan
  if (plan.writersTry) yield { ...plan, writersTry: false }
  if (plan.readersTry) yield { ...plan, readersTry: false }
  if (pageReads) yield { ...plan, pageReads: false }
  if (ends !== undefined) yield { ...plan, ends: undefined }
  if (leavesAfter !== undefined) yield { ...plan, leavesAfter: undefined }
  if (borrows > 0) yield { ...plan, borrows: 0 }
  if (free < AT.blocks) yield { ...plan, free: AT.blocks }
  if (reads.length > 1) yield { ...plan, reads: reads.slice(1) }
  if (writes.length > 1)
    for (const i of writes.keys()) yield { ...plan, writes: writes.toSpliced(i, 1) }
  for (const [i, sizes] of writes.entries()) {
    if (sizes.length === 1) continue
    for (const j of sizes.keys()) yield { ...plan, writes: writes.with(i, sizes.toSpliced(j, 1)) }
  }
}

/** With fewer writers or readers the one that ends may not be there any more. */
const withoutStrangers = (plan: PipePlan): PipePlan =>
  (plan.ends ?? 0) < readerOf(plan, plan.reads.length) ? plan : { ...plan, ends: undefined }

function planOf(dice: Dice): PipePlan {
  const writes = list(dice.between(1, MOST_WRITERS), () => writesOf(dice))
  const reads = list(dice.between(1, MOST_READERS), () => dice.pick(READS))
  const ends = dice.chance(0.3) ? dice.below(writes.length + reads.length) : undefined
  const plan: PipePlan = {
    isChecked: dice.chance(0.5),
    writes,
    reads,
    leavesAfter: dice.pick(LEAVES_AFTER),
    free: dice.pick(FREE),
    borrows: dice.pick([0, 0, 1, 5]),
    ends,
    pageReads: ends === undefined && dice.chance(0.3),
  }
  const writersTry = dice.chance(0.25)
  // The page comes back after a while in any case.
  return { ...plan, writersTry, readersTry: !plan.pageReads && dice.chance(0.25) }
}

export const pipe: Recipe<PipePlan> = {
  name: "pipe",
  program: join(import.meta.dir, "pipe-program.ts"),
  always: Object.values<string>(PipeProperty).concat(
    Object.values(PartProperty),
    Object.values(ThreadProperty),
  ),
  sometimes: Object.values<string>(PipeMoment).concat(BEGAN_ANEW),
  changes: CHANGES,
  globals: checks,
  // One more borrows blocks, and one is the page.
  actors: MOST_WRITERS + MOST_READERS + 2,
  length: 4000,
  // Without a free block all goes through a small ring, which takes many steps each time that it is full.
  limit: 400_000,
  holdups: { seeds: 0, actors: 0, odds: [0], oddsAtRisk: [0], ms: [1] },
  plan: planOf,
  actorsOf,
  mortals: ({ ends }) => (ends === undefined ? [] : [ends]),
  smaller: (plan) => Array.from(smaller(plan), withoutStrangers),
}
