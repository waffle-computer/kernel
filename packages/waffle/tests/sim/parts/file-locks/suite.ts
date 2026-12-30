/** Locks on files and on bytes of them, of all three kinds. */
import { join } from "node:path"
import { type Dice, ThreadProperty, type ThreadSuite } from "../../engine.ts"
import { LockKind, LockMode } from "../../../../kernel/tables/file-locks.ts"
import { CHANGES, checks } from "../../lock/changes.ts"
import { PartProperty } from "../rules.ts"
import { faults } from "./faults.ts"
import {
  actorsOf,
  type FileLocksPlan,
  LAST_BYTE,
  type Locker,
  type Request,
  VICTIM,
} from "./plan.ts"
import { FileLocksMoment, FileLocksProperty } from "./rules.ts"

const KINDS = [LockKind.FLOCK, LockKind.PROCESS, LockKind.PROCESS, LockKind.FILE] as const
const MODES = [LockMode.READ, LockMode.WRITE, LockMode.WRITE, LockMode.NONE] as const
const RESTS = [0, 0, 5, 40] as const
const [FEWEST, MOST, MOST_REQUESTS] = [2, 4, 5] as const
const [CIRCLES, CLOSES, MIXED] = [0.1, 0.1, 0.4] as const

const list = <T>(count: number, one: () => T): T[] => Array.from({ length: count }, one)
function requestOf(dice: Dice): Request {
  const [file, rests] = [dice.pick([0, 0, 1]), dice.pick(RESTS)]
  if (dice.chance(CLOSES))
    return { file, mode: LockMode.NONE, from: 0, to: LAST_BYTE, rests, closes: true }
  const from = dice.below(LAST_BYTE + 1)
  return {
    file,
    mode: dice.pick(MODES),
    from,
    to: dice.between(from, LAST_BYTE),
    rests,
  }
}
/** Each program has one byte and wants the next one's, after a while in which the others get theirs. */
function circleOf(dice: Dice): FileLocksPlan["programs"] {
  const count = dice.between(FEWEST + 1, MOST)
  const byteOf = (at: number, rests: number): Request => {
    const byte = at % count
    return { file: 0, mode: LockMode.WRITE, from: byte, to: byte, rests }
  }
  return Array.from({ length: count }, (_, i) => ({
    kind: LockKind.PROCESS,
    requests: [byteOf(i, dice.pick(RESTS)), byteOf(i + 1, 0)],
  }))
}
function* smaller(plan: FileLocksPlan): Generator<FileLocksPlan> {
  const { programs, ends } = plan
  if (ends) yield { ...plan, ends: false }
  if (programs.length > FEWEST)
    for (const i of programs.keys()) yield { ...plan, programs: programs.toSpliced(i, 1) }
  for (const [i, one] of programs.entries()) {
    if (one.requests.length === 1) continue
    for (const j of one.requests.keys())
      yield {
        ...plan,
        programs: programs.with(i, { ...one, requests: one.requests.toSpliced(j, 1) }),
      }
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
  plan(dice) {
    const [isChecked, ends] = [dice.chance(0.5), dice.chance(0.5)]
    if (dice.chance(CIRCLES)) return { isChecked, ends, programs: circleOf(dice) }
    const [isMixed, kind] = [dice.chance(MIXED), dice.pick(KINDS)]
    const programs = list(dice.between(FEWEST, MOST), (): Locker => ({
      kind: isMixed ? dice.pick(KINDS) : kind,
      requests: list(dice.between(1, MOST_REQUESTS), () => requestOf(dice)),
    }))
    return { isChecked, ends, programs }
  },
  actorsOf,
  mortals: ({ ends }) => (ends ? [VICTIM] : []),
  smaller: (plan) => Array.from(smaller(plan)),
}
