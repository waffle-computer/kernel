import { join } from "node:path"
import {
  buildProgram,
  type fc,
  type Mutant,
  type Suite,
  type SuiteMutant,
  type World,
} from "../../engine.ts"
import type { BuiltCore } from "../../rust/volume-calls.ts"
import type { useRust } from "./mounted.ts"
import { LOCK_CHECKS } from "../suite.ts"
import type { Finding, Referee, Search } from "./referee.ts"

const STREAM = "search"

export interface SearchMutant extends SuiteMutant {
  /** Something else in the store that would make up for the first change. */
  readonly also?: Mutant
}
export interface SearchOptions<Input> {
  readonly name: string
  /** The file in this directory that exports `play`. */
  readonly program: string
  /** Only programs that open the shared store load its lock. */
  readonly usesStore: boolean
  readonly input: fc.Arbitrary<Input>
  readonly checks: readonly string[]
  readonly witnesses?: readonly string[]
  readonly mutants?: readonly SearchMutant[]
}

/** The core of a program that opens the shared store. */
export interface SearchCore {
  /** Whether a fault is planted there, and not in the program. */
  has(fault: Mutant): boolean
  build(fault?: Mutant): Promise<BuiltCore & { readonly fingerprint: string }>
}

const refereeOf = (world: World, checked: Set<string>): Referee => ({
  checked: (check) => void checked.add(check),
  pick: (count) => world.pick(STREAM, count),
  note: (what) => world.note(what),
  sometimes: (witness) => world.sometimes(witness),
})
function judge(world: World, checked: ReadonlySet<string>, found: Finding | undefined): void {
  for (const check of checked) world.always(check, true, "")
  if (found) world.always(found.check, false, found.cause, found.detail)
}

/**
 * A search is one program that has the store and a file in memory. It plays an input from start to end and says what was
 * wrong first. So a seed repeats it, and a failing input is made smaller, as with any other suite.
 */
export function searchSuite<Input>(
  options: SearchOptions<Input>,
  withCore?: SearchCore,
): Suite<Input> {
  const { name, program, usesStore, input, checks, witnesses = [], mutants = [] } = options
  return {
    name,
    input,
    always: checks,
    sometimes: witnesses,
    delays: [0],
    mutants,
    async prepare(mutant) {
      const entry = join(import.meta.dir, program)
      const also = mutants.find(({ name }) => name === mutant?.name)?.also
      const inCore = mutant && withCore?.has(mutant) ? mutant : undefined
      const lock = usesStore ? LOCK_CHECKS : undefined
      const built = await buildProgram<Search<Input> & { useRust: typeof useRust }>(
        entry,
        lock,
        inCore ? undefined : mutant,
        also,
      )
      const core = await withCore?.build(inCore)
      return {
        fingerprint: core ? `${built.fingerprint} ${core.fingerprint}` : built.fingerprint,
        async run(world, input) {
          const worker = world.spawn("search", built)
          const checked = new Set<string>()
          await world.call(worker, "play", async (program) => {
            if (core) program.useRust(core, (...found) => world.always(...found))
            judge(world, checked, await program.play(input, refereeOf(world, checked)))
          })
        },
      }
    },
  }
}
