import { expect } from "bun:test"
import { simulate } from "../../../../../tools/waffle-sim/tests/simulate.ts"
import type { Seed } from "../../../../../tools/waffle-sim/random.ts"
import { Verdict } from "../../../../../tools/waffle-sim/trace.ts"
import { DISKFS_OPFS_META } from "../../../vfs/diskfs/opfs-layout.ts"
import { isFull } from "../effort.ts"
import { Engine, StorageCall, type StorageStep, type Tick, type World } from "../simulator.ts"
import { Counted, Pace, type Crash, type Site, type SiteOptions, type Victim } from "./site.ts"

const ENGINES = Object.values(Engine)
const DELAYS: readonly Tick[] = [0, 300, 5000]
/** Steps count from one, so a crash planned for this one never happens. */
const NO_STEP = 0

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
) => Promise<{ readonly site: Site; readonly found: T }>

/** Where a crash hits. Up to it, a run with the same engine and seed takes the same steps. */
interface Point {
  readonly engine: Engine
  readonly seed: Seed
  readonly step: number
}

interface Sweep<T> {
  readonly scenario: Scenario<T>
  readonly victim: Victim
  /** How much of a write to keep, one run each, besides nothing of it. */
  readonly torn: readonly number[]
}

async function runAt<T>({ scenario, victim }: Sweep<T>, point: Point, kept: number) {
  const { engine, seed, step } = point
  const crash = { victim, counted: Counted.EVERY, step, kept }
  let outcome: Awaited<ReturnType<Scenario<T>>> | undefined
  const { verdict, violation } = await simulate(
    async (world) => {
      outcome = await scenario(world, { engine, pace: Pace.LATE, fillsUp: false }, crash)
    },
    { seed, delays: DELAYS },
  )
  expect({ point, crash, violation }).toEqual({ point, crash, violation: undefined })
  expect(verdict).toBe(Verdict.PASSED)
  return outcome!
}

/** Crash at `point`, and once more for each way to tear it. Empty if the scenario ends before it. */
async function crashAt<T>(sweep: Sweep<T>, point: Point): Promise<readonly Crashed<T>[]> {
  const { site, found } = await runAt(sweep, point, 0)
  const step = site.crashedAt
  if (!step) return []
  const all: Crashed<T>[] = [{ step, kept: 0, found }]
  if (step.call !== StorageCall.WRITE) return all
  for (const kept of sweep.torn)
    all.push({ step, kept, found: (await runAt(sweep, point, kept)).found })
  return all
}

/** Steps are of one kind if the same client does the same to a file that has the same part. */
function kindOf({ client, call, path, at, creates }: StorageStep): string {
  const role = client.replace(/#.*/, "")
  const anyId = path.replaceAll(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "*")
  return JSON.stringify([role, call, anyId, creates, at === 0])
}

/** The first step of each kind and the last step of all, shared out among the engines. */
async function samplePoints<T>(sweep: Sweep<T>): Promise<readonly Point[]> {
  const kinds = new Map<string, Point[]>()
  const ends: Point[] = []
  for (const [index, engine] of ENGINES.entries()) {
    const start = { engine, seed: BigInt(index) }
    const { site } = await runAt(sweep, { ...start, step: NO_STEP }, 0)
    const own = Map.groupBy(site.steps.entries(), ([, step]) => kindOf(step))
    for (const [kind, [first]] of own) {
      const point = { ...start, step: first![0] + 1 }
      kinds.set(kind, (kinds.get(kind) ?? []).concat(point))
    }
    ends.push({ ...start, step: site.steps.length })
  }
  const points = Array.from(kinds.values(), (engines, index) => engines[index % engines.length]!)
  return points.concat(ends[0]!)
}

function* everyPoint(): Generator<Point> {
  for (let step = 1; ; step++)
    yield { engine: ENGINES[step % ENGINES.length]!, seed: BigInt(step), step }
}

/**
 * Run `scenario` with a crash at its first storage step, then at its second, and so on to its end. The
 * short run crashes at one step of each kind instead.
 */
export async function crashAcross<T>(sweep: Sweep<T>): Promise<readonly Crashed<T>[]> {
  const all: Crashed<T>[] = []
  for (const point of isFull ? everyPoint() : await samplePoints(sweep)) {
    const crashed = await crashAt(sweep, point)
    if (crashed.length === 0) break
    all.push(...crashed)
  }
  return all
}

/** The write that makes a volume of an empty file. */
export function isFirstSuperblock({ call, path, at }: StorageStep): boolean {
  return call === StorageCall.WRITE && path.endsWith(`/${DISKFS_OPFS_META}`) && at === 0
}
