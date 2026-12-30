import { join } from "node:path"
import { Access } from "../../../../kernel/tables/layout.ts"
import { type Dice, ThreadProperty, type ThreadSuite } from "../../engine.ts"
import { CHANGES, checks } from "../../lock/changes.ts"
import { PartProperty } from "../rules.ts"
import { faults } from "./faults.ts"
import { actorsOf, BOTH, type FifoPlan, FIRST, MOST, type Visit } from "./plan.ts"
import { FifoMoment, FifoProperty } from "./properties.ts"

const WAYS = [Access.Read, Access.Write, BOTH] as const
const [INTERRUPT, REPLACE, DEATH] = [0.15, 0.35, 0.35] as const
const HALF = 0.5

function planOf(dice: Dice): FifoPlan {
  const isChecked = dice.chance(HALF)
  if (dice.chance(INTERRUPT)) {
    const access = dice.pick([Access.Read, Access.Write])
    return { isChecked, interrupt: true, programs: [[{ access, nonblock: false, io: false }], []] }
  }
  const count = dice.between(2, MOST)
  const replaces = dice.chance(REPLACE) ? dice.below(count) : undefined
  const programs = Array.from({ length: count }, (_, actor) => {
    const visits = dice.between(1, 2)
    return Array.from({ length: visits }, (_, index) => ({
      access: dice.pick(WAYS),
      nonblock: dice.chance(HALF),
      io: dice.chance(0.75),
      keep: index === visits - 1 && dice.chance(HALF),
      replace: actor === replaces && index === FIRST,
    }))
  })
  return { isChecked, programs, ends: dice.chance(DEATH) ? dice.below(count) : undefined }
}

function* smaller(plan: FifoPlan): Generator<FifoPlan> {
  if (plan.interrupt) return
  const { programs, ends } = plan
  if (ends !== undefined) yield { ...plan, ends: undefined }
  if (programs.length > 1 && ends !== programs.length - 1)
    yield { ...plan, programs: programs.slice(0, -1) }
  for (const [actor, visits] of programs.entries()) {
    const withVisits = (next: readonly Visit[]): FifoPlan => ({
      ...plan,
      programs: programs.with(actor, next),
    })
    if (visits.length > 1) yield withVisits(visits.slice(1))
    for (const [index, visit] of visits.entries()) {
      if (visit.io) yield withVisits(visits.with(index, { ...visit, io: false }))
      if (visit.replace) yield withVisits(visits.with(index, { ...visit, replace: false }))
    }
  }
}

export const fifo: ThreadSuite<FifoPlan> = {
  name: "fifo",
  program: join(import.meta.dir, "fifo-program.ts"),
  always: Object.values<string>(FifoProperty).concat(
    Object.values(PartProperty),
    Object.values(ThreadProperty),
  ),
  sometimes: Object.values(FifoMoment).filter((moment) => moment !== FifoMoment.REPLACED),
  mutants: faults,
  changes: CHANGES,
  globals: checks,
  actors: MOST + 1,
  length: 3000,
  limit: 200_000,
  holdups: { seeds: 0, actors: 0, odds: [0], oddsAtRisk: [0], ms: [1] },
  plan: planOf,
  actorsOf,
  mortals: ({ ends }) => (ends === undefined ? [] : [ends]),
  smaller: (plan) => Array.from(smaller(plan)),
}
