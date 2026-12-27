import { join } from "node:path"
import { SeededDecisions, type Decisions } from "../decisions.ts"
import type { Tick } from "../events.ts"
import { buildProgram, type Program } from "../program.ts"
import type { Violation } from "../properties.ts"
import type { Seed } from "../random.ts"
import { TraceWriter, type Verdict } from "../trace.ts"
import { World } from "../world.ts"

interface SimulateOptions {
  readonly seed?: Seed
  readonly decisions?: Decisions
  readonly delays?: readonly Tick[]
  readonly maxEvents?: number
  /** Replay these lines instead of only recording. */
  readonly expected?: readonly string[]
}

export interface Simulated {
  readonly verdict: Verdict
  readonly violation: Violation | undefined
  readonly hash: string
  readonly lines: readonly string[]
}

/** Build one of the small programs in `programs/`. */
export function testProgram<Exports>(name: string): Promise<Program<Exports>> {
  return buildProgram<Exports>(join(import.meta.dir, "programs", `${name}.ts`))
}

/** A scenario that throws, such as from an `expect`, fails its test instead of only its run. */
function rethrowScenario(violation: Violation | undefined): void {
  if (!violation?.cause.startsWith("scenario: ")) return
  throw new Error(`${violation.cause}\n${violation.detail}`)
}

/** What `run` failed with. Unlike `expect().rejects`, this lets the engine's event loop turn. */
export function failureOf(run: Promise<unknown>): Promise<unknown> {
  return run.then(
    () => undefined,
    (error: unknown) => error,
  )
}

/** Run one scenario in a world of its own. */
export async function simulate(
  scenario: (world: World) => Promise<void>,
  options: SimulateOptions = {},
): Promise<Simulated> {
  const { seed = 1n, delays, maxEvents } = options
  const trace = new TraceWriter(options.expected)
  const decisions = options.decisions ?? new SeededDecisions(seed)
  const world = new World({ seed, decisions, trace, delays, maxEvents })
  const verdict = await world.run(() => scenario(world))
  const { violation } = world.properties
  rethrowScenario(violation)
  return { verdict, violation, hash: trace.hash(), lines: trace.lines }
}
