import fc from "fast-check"
import type { Tick } from "./events.ts"
import type { Mutant } from "./program.ts"
import { RandomStream, type Seed } from "./random.ts"
import type { World } from "./world.ts"

/** For suites outside this directory, which cannot resolve its packages. */
export { fc }

/** A defect the suite must find, and the check that has to name it. */
export interface SuiteMutant extends Mutant {
  readonly caughtBy: string
  /** Seeds that show it, for a defect that few seeds show. A short search tries only these. */
  readonly shownBy?: readonly Seed[]
}

/** A suite whose programs are built. */
export interface PreparedSuite<Input = unknown> {
  /** Identifies the code under test, for the trace. */
  readonly fingerprint: string
  /** One scenario. It ends when the promise settles. */
  run(world: World, input: Input): Promise<void>
}

export interface Suite<Input = unknown> {
  readonly name: string
  /**
   * What a run is asked to do, as JSON data. Leave out `map` and `chain`: a failing input is
   * shrunk from its value alone.
   */
  readonly input: fc.Arbitrary<Input>
  /** Safety checks that every campaign has to have made. */
  readonly always: readonly string[]
  /** Rare states that every campaign has to have reached. */
  readonly sometimes: readonly string[]
  readonly mutants: readonly SuiteMutant[]
  /** How long a message or a device may take. The first is the plainest. */
  readonly delays: readonly Tick[]
  /** When a run counts as endless, for a suite whose runs are longer than most. */
  readonly maxEvents?: number
  prepare(mutant?: Mutant): Promise<PreparedSuite<Input>>
}

/** The input a seed stands for. */
export function inputOf<Input>(suite: Suite<Input>, seed: Seed): Input {
  const options = { seed: new RandomStream(seed, "input").int32(), numRuns: 1 }
  return fc.sample(suite.input, options)[0]!
}
