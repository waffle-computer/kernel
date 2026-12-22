import { expect } from "bun:test"
import { simulate } from "../../../../../tools/waffle-sim/tests/simulate.ts"
import { Verdict } from "../../../../../tools/waffle-sim/trace.ts"
import { DISKFS_OPFS_META } from "../../../vfs/diskfs/opfs-layout.ts"
import { Engine, StorageCall, type StorageStep, type Tick, type World } from "../simulator.ts"
import { Counted, Pace, type Crash, type SiteOptions, type Victim } from "./site.ts"

const ENGINES = Object.values(Engine)
const DELAYS: readonly Tick[] = [0, 300, 5000]

/** What a crash hit, and what the scenario says about the run. */
export interface Crashed<T> {
  readonly step: StorageStep
  /** How much of the step reached the file, if it was a write. */
  readonly kept: number
  readonly found: T
}

/** A scenario that `crash` hits, if it takes enough storage steps, and what was found after it. */
export type Scenario<T> = (
  world: World,
  options: SiteOptions,
  crash: Crash,
) => Promise<{ readonly step: StorageStep | undefined; readonly found: T }>

async function crashAt<T>(scenario: Scenario<T>, crash: Crash): Promise<Crashed<T> | undefined> {
  const engine = ENGINES[crash.step % ENGINES.length]!
  const options = { engine, pace: Pace.LATE, fillsUp: false }
  let outcome: Awaited<ReturnType<Scenario<T>>> | undefined
  const { verdict, violation } = await simulate(
    async (world) => {
      outcome = await scenario(world, options, crash)
    },
    { seed: BigInt(crash.step), delays: DELAYS },
  )
  expect({ crash, violation }).toEqual({ crash, violation: undefined })
  expect(verdict).toBe(Verdict.PASSED)
  const { step, found } = outcome!
  return step && { step, kept: crash.kept, found }
}

/**
 * Run `scenario` with a crash at its first storage step, then at its second, and so on to its end. A
 * write is hit once with nothing of it kept, and once with each of `torn` bytes.
 */
export async function crashAtEveryStep<T>(
  scenario: Scenario<T>,
  victim: Victim,
  torn: readonly number[] = [],
): Promise<readonly Crashed<T>[]> {
  const all: Crashed<T>[] = []
  for (let step = 1; ; step++) {
    const crash = { victim, counted: Counted.EVERY, step, kept: 0 }
    const crashed = await crashAt(scenario, crash)
    if (!crashed) return all
    all.push(crashed)
    if (crashed.step.call !== StorageCall.WRITE) continue
    for (const kept of torn) all.push((await crashAt(scenario, { ...crash, kept }))!)
  }
}

/** The write that makes a volume of an empty file. */
export function isFirstSuperblock({ call, path, at }: StorageStep): boolean {
  return call === StorageCall.WRITE && path.endsWith(`/${DISKFS_OPFS_META}`) && at === 0
}
