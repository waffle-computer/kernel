/** Locks on files and on bytes of them, of all three kinds. */
import { join } from "node:path"
import { type Dice, ThreadProperty, type ThreadSuite } from "../../engine.ts"
import { LockKind, LockMode } from "../../../kernel/core.ts"
import { CHANGES, checks } from "../../lock/changes.ts"
import { PartProperty } from "../rules.ts"
import { faults } from "./faults.ts"
import { actorsOf, type FileLocksPlan, LAST_BYTE, type Request, VICTIM } from "./plan.ts"
import { FileLocksMoment, FileLocksProperty } from "./rules.ts"

const KINDS = [LockKind.FLOCK, LockKind.PROCESS, LockKind.PROCESS, LockKind.FILE] as const
const MODES = [LockMode.READ, LockMode.WRITE, LockMode.WRITE, LockMode.NONE] as const
const RESTS = [0, 0, 5, 40] as const
const [FEWEST, MOST, MOST_REQUESTS] = [2, 4, 5] as const

const list = <T>(count: number, one: () => T): T[] => Array.from({ length: count }, one)
function requestOf(dice: Dice): Request {
  const from = dice.below(LAST_BYTE + 1)
  return {
    file: dice.pick([0, 0, 1]),
    mode: dice.pick(MODES),
    from,
    to: dice.between(from, LAST_BYTE),
    rests: dice.pick(RESTS),
  }
}
function* smaller(plan: FileLocksPlan): Generator<FileLocksPlan> {
  const { programs, ends } = plan
  if (ends) yield { ...plan, ends: false }
  if (programs.length > FEWEST)
    for (const i of programs.keys()) yield { ...plan, programs: programs.toSpliced(i, 1) }
  for (const [i, requests] of programs.entries()) {
    if (requests.length === 1) continue
    for (const j of requests.keys())
      yield { ...plan, programs: programs.with(i, requests.toSpliced(j, 1)) }
  }
}

export const fileLocks: ThreadSuite<FileLocksPlan> = {
  name: "file-locks",
  program: join(import.meta.dir, "file-locks-program.ts"),
  always: Object.values<string>(FileLocksProperty).concat(
    Object.values(PartProperty),
    Object.values(ThreadProperty),
  ),
  sometimes: Object.values(FileLocksMoment),
  mutants: faults,
  changes: CHANGES,
  globals: checks,
  actors: MOST + 1,
  length: 1500,
  limit: 200_000,
  holdups: { seeds: 0, actors: 0, odds: [0], oddsAtRisk: [0], ms: [1] },
  plan: (dice) => ({
    isChecked: dice.chance(0.5),
    kind: dice.pick(KINDS),
    programs: list(dice.between(FEWEST, MOST), () =>
      list(dice.between(1, MOST_REQUESTS), () => requestOf(dice)),
    ),
    ends: dice.chance(0.5),
  }),
  actorsOf,
  mortals: ({ ends }) => (ends ? [VICTIM] : []),
  smaller: (plan) => Array.from(smaller(plan)),
}
