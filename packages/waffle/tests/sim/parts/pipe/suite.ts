/** Pipes of all sizes, with many free blocks for them and with none. */
import { join } from "node:path"
import { type Dice, ThreadProperty, type ThreadSuite } from "../../engine.ts"
import { KEPT_BLOCKS, PIPE_BUF } from "../../../kernel/core.ts"
import { CHANGES, checks } from "../../lock/changes.ts"
import { AT } from "../../lock/tables.ts"
import { PartProperty } from "../rules.ts"
import { faults } from "./faults.ts"
import { actorsOf, type PipePlan } from "./plan.ts"
import { PipeMoment, PipeProperty } from "./rules.ts"

/** Around the sizes at which a pipe does something else: a write that goes in as a whole, and one that fills its small ring or its block. */
const WRITES = [1, 100, PIPE_BUF - 1, PIPE_BUF, PIPE_BUF + 1, 20_000, 65_536, 70_000] as const
const READS = [1000, PIPE_BUF, 65_536, 100_000] as const
/** Many, the last one that a pipe may have, one that is kept for others, and none. */
const FREE = [AT.blocks, KEPT_BLOCKS + 1, KEPT_BLOCKS + 1, KEPT_BLOCKS, 1, 0] as const
const [MOST_WRITERS, MOST_READERS, MOST_WRITES] = [2, 2, 4] as const

const list = <T>(count: number, one: () => T): T[] => Array.from({ length: count }, one)
const writesOf = (dice: Dice): number[] =>
  list(dice.between(1, MOST_WRITES), () => dice.pick(WRITES))

function* smaller(plan: PipePlan): Generator<PipePlan> {
  const { writes, reads, free, borrows } = plan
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

export const pipe: ThreadSuite<PipePlan> = {
  name: "pipe",
  program: join(import.meta.dir, "pipe-program.ts"),
  always: Object.values<string>(PipeProperty).concat(
    Object.values(PartProperty),
    Object.values(ThreadProperty),
  ),
  sometimes: Object.values(PipeMoment),
  mutants: faults,
  changes: CHANGES,
  globals: checks,
  actors: MOST_WRITERS + MOST_READERS + 1,
  length: 4000,
  // Without a free block all goes through a small ring, which takes many steps each time that it is full.
  limit: 400_000,
  holdups: { seeds: 0, actors: 0, odds: [0], oddsAtRisk: [0], ms: [1] },
  plan: (dice) => ({
    isChecked: dice.chance(0.5),
    writes: list(dice.between(1, MOST_WRITERS), () => writesOf(dice)),
    reads: list(dice.between(1, MOST_READERS), () => dice.pick(READS)),
    free: dice.pick(FREE),
    borrows: dice.pick([0, 0, 1, 5]),
  }),
  actorsOf,
  smaller: (plan) => Array.from(smaller(plan)),
}
