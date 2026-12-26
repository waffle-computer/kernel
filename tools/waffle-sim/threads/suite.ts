/** What a suite for several threads adds to its program: the cases that seeds stand for, and defects that it must find. */
import type { Mutant, ProgramGlobals } from "../program.ts"
import type { SuiteMutant } from "../suite.ts"
import type { Dice } from "./dice.ts"
import type { WasmParts } from "./wasm.ts"

/** In how many of the seeds actors are put aside, how many of them, how often, and for how long. */
export interface Holdups {
  readonly seeds: number
  readonly actors: number
  /** Chances before an ordinary store or swap, and where the code says that others must not come in between. A seed has one of each. */
  readonly odds: readonly number[]
  readonly oddsAtRisk: readonly number[]
  readonly ms: readonly number[]
}
export interface ThreadSuite<Plan = unknown> {
  readonly name: string
  /** The file that exports the `Subject`. */
  readonly program: string
  /** Checks that every campaign has to have made, and rare states that it has to have reached. */
  readonly always: readonly string[]
  readonly sometimes: readonly string[]
  readonly mutants: readonly SuiteMutant[]
  /** What is different from the code that ships, so that a seed gets to what matters. */
  readonly changes: readonly Mutant[]
  /** Builds the code in WebAssembly that the program calls. It gets those of the changes and defects that are in Rust. */
  readonly wasm?: (changes: readonly Mutant[]) => Promise<WasmParts>
  /** The most actors that a plan has. */
  readonly actors: number
  /** Accesses of a usual run, so that switches and deaths fall inside it, and the most that a run may make. */
  readonly length: number
  readonly limit: number
  /** How long one access takes in milliseconds. */
  readonly stepMs?: number
  readonly holdups: Holdups
  /** What a run is asked to do, as JSON data. */
  plan(dice: Dice): Plan
  actorsOf(plan: Plan): number
  /** Names that the program finds besides those of the language. */
  readonly globals?: { readonly names: readonly string[]; valuesFor(plan: Plan): ProgramGlobals }
  /** Actors that may end by themselves at any access. */
  mortals?(plan: Plan): readonly number[]
  /** Plans with less in them, the smallest first. */
  smaller(plan: Plan): readonly Plan[]
}
