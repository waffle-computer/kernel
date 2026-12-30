/** Numbers of Workers that are given away again and again, while others wait for the lock and end at any step. */
import { join } from "node:path"
import { type Dice, ThreadProperty, type ThreadSuite } from "../../engine.ts"
import { CHANGES, checks } from "../changes.ts"
import { FROM_STOPPED, LockProperty } from "../properties.ts"
import { faults } from "./faults.ts"
import { actorsOf, type Cut, type DiskPlan, End, type Life, type LivesPlan } from "./plan.ts"
import { LivesMoment, LivesProperty } from "./rules.ts"

const [FEWEST_NUMBERS, MOST_NUMBERS] = [2, 4] as const
const MOST_LIVES = 9
const RESTS_MS = [0, 0, 0.2, 2] as const

/** A change takes about so many accesses at the most. */
const CHANGE_STEPS = 40
/** One that frees files opens them first, and takes the lock after so many accesses. All of it takes so many. */
interface FreeingSteps {
  readonly opening: number
  readonly all: number
}
function stepsOf(dice: Dice, { opening, all }: FreeingSteps): number {
  const from = dice.chance(0.5) ? opening : 0
  return from + dice.below(all - from)
}
function cutOf(dice: Dice, { times, frees }: Life, freeing: FreeingSteps): Cut {
  const steps = frees ? stepsOf(dice, freeing) : dice.below(CHANGE_STEPS)
  const cut = { change: dice.below(times), steps }
  return dice.chance(0.3) ? { ...cut, again: dice.below(12) } : cut
}
/** Accesses for what tidies up in a Worker that was ended. It may be gone in the middle of that. */
const goesOnOf = (dice: Dice): number | undefined =>
  dice.chance(0.4) ? dice.pick([4, 12, 100]) : undefined
/** Some of their calls break down. */
function withCuts(
  dice: Dice,
  lives: LivesPlan["lives"],
  freeing: FreeingSteps,
): LivesPlan["lives"] {
  return lives.map((own) =>
    own.map((life) => (dice.chance(0.4) ? { ...life, cut: cutOf(dice, life, freeing) } : life)),
  )
}
/** Each change that lets go of files makes hundreds of accesses. */
const MOST_FREES = 6
/** Some let go of files, and bring a program from a file meanwhile. */
function withFiles(dice: Dice, life: Life): Life {
  if (!dice.chance(0.3)) return life
  const frees = dice.chance(0.8)
  const loads = dice.chance(0.8) ? dice.pick([2, 6, 20]) : undefined
  return { ...life, times: Math.min(life.times, MOST_FREES), frees, loads }
}
const lifeOf = (dice: Dice, isLast: boolean): Life =>
  withFiles(dice, {
    times: dice.between(1, 8),
    restMs: dice.pick(RESTS_MS),
    end: isLast ? End.NEVER : dice.pick([End.MARKED, End.MARKED, End.UNMARKED, End.ALONE]),
    afterMs: dice.pick([0, 1, 1, 2, 4]),
    afterSteps: dice.between(1, 200),
    goesOn: goesOnOf(dice),
  })
function anyLives(dice: Dice): readonly (readonly Life[])[] {
  const lives = Array.from({ length: dice.between(FEWEST_NUMBERS, MOST_NUMBERS) }, () => [
    lifeOf(dice, true),
  ])
  // Most of them go to a few numbers, so that some are given away several times.
  for (let more = dice.below(MOST_LIVES - lives.length + 1); more > 0; more--)
    dice.pick(lives).unshift(lifeOf(dice, false))
  return lives
}
const busyLife = (dice: Dice, isLast: boolean): Life =>
  withFiles(dice, {
    times: dice.pick([6, 12, 20]),
    restMs: 0,
    end: isLast ? End.NEVER : End.MARKED,
    afterMs: dice.pick([0, 1, 1, 2]),
    afterSteps: 0,
    goesOn: goesOnOf(dice),
  })
/**
 * Everybody wants the lock all the time, and the page marks one Worker after the other. Only so it happens often enough that
 * one wins the lock after its mark and ends with it, while others are about to take it.
 */
function busyLives(dice: Dice): readonly (readonly Life[])[] {
  const many = Array.from({ length: dice.between(2, 5) }, () => busyLife(dice, false)).concat(
    busyLife(dice, true),
  )
  return [many].concat(Array.from({ length: dice.between(1, 2) }, () => [busyLife(dice, true)]))
}
/** Accesses of the disk Worker for each of its changes, about. In Rust it marks first what it changes. */
const DISK_STEPS = 10
const DISK_STEPS_IN_RUST = 40
function diskOf(dice: Dice, steps: number): DiskPlan {
  const times = dice.between(1, 8)
  const restMs = dice.pick(RESTS_MS)
  if (dice.chance(0.5)) return { times, restMs }
  return { times, restMs, afterSteps: dice.between(1, times * steps) }
}
function planOf(dice: Dice, freeing: FreeingSteps, diskSteps = DISK_STEPS): LivesPlan {
  const lives = dice.chance(0.5) ? anyLives(dice) : busyLives(dice)
  return {
    isChecked: dice.chance(0.5),
    lives: dice.chance(0.4) ? withCuts(dice, lives, freeing) : lives,
    ...(dice.chance(0.5) && { disk: diskOf(dice, diskSteps) }),
    ...(dice.chance(0.3) && { stopMs: dice.pick([0, 1, 1, 2, 5, 12]) }),
    ...(dice.chance(0.2) && { throwsMs: dice.pick([0, 1, 1, 2, 5]) }),
    ...(dice.chance(0.5) && { asks: true }),
  }
}

/** The same life with less in it. */
function* smallerLives(life: Life): Generator<Life> {
  if (life.times > 1) yield { ...life, times: life.times - 1 }
  if (life.restMs > 0) yield { ...life, restMs: 0 }
  if (life.cut) yield { ...life, cut: undefined }
  if (life.goesOn !== undefined) yield { ...life, goesOn: undefined }
  if (life.frees) yield { ...life, frees: undefined }
  if (life.loads !== undefined) yield { ...life, loads: undefined }
}
/** Plans with one life, one change or one kind of trouble less. */
function* smaller(plan: LivesPlan): Generator<LivesPlan> {
  const { lives, disk, stopMs } = plan
  if (stopMs !== undefined) yield { ...plan, stopMs: undefined }
  if (plan.throwsMs !== undefined) yield { ...plan, throwsMs: undefined }
  if (plan.asks) yield { ...plan, asks: undefined }
  if (disk) yield { ...plan, disk: undefined }
  if (disk?.afterSteps !== undefined) yield { ...plan, disk: { ...disk, afterSteps: undefined } }
  if (lives.length > 1)
    for (const i of lives.keys()) yield { ...plan, lives: lives.toSpliced(i, 1) }
  for (const [i, own] of lives.entries()) {
    const withOwn = (others: readonly Life[]): LivesPlan => ({
      ...plan,
      lives: lives.with(i, others),
    })
    if (own.length > 1) for (const k of own.keys()) yield withOwn(own.toSpliced(k, 1))
    for (const [k, life] of own.entries())
      for (const less of smallerLives(life)) yield withOwn(own.with(k, less))
  }
}

/** For the core in Rust, where files and names take more accesses. */
export const planInRust = (dice: Dice): LivesPlan =>
  planOf(dice, { opening: 1600, all: 2100 }, DISK_STEPS_IN_RUST)
export const lockLives: ThreadSuite<LivesPlan> = {
  name: "lock-lives",
  program: join(import.meta.dir, "lives-in-typescript.ts"),
  always: Object.values<string>(LockProperty).concat(
    Object.values(LivesProperty),
    Object.values(ThreadProperty),
  ),
  sometimes: Object.values<string>(LivesMoment).concat(FROM_STOPPED),
  mutants: faults,
  changes: CHANGES,
  globals: checks,
  actors: 2 + MOST_LIVES,
  length: 3_000,
  limit: 100_000,
  stepMs: 0.02,
  holdups: {
    seeds: 0.9,
    actors: 0.8,
    odds: [0, 0.02],
    oddsAtRisk: [0.1, 0.3, 0.6],
    // The longest is longer than a sleeper sleeps before it looks at the lock by itself.
    ms: [0.1, 1, 5, 60],
  },
  plan: (dice) => planOf(dice, { opening: 1300, all: 1700 }),
  actorsOf,
  smaller: (plan) => Array.from(smaller(plan)),
}
