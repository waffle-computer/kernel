/** How the libraries of our C programs are described for the join, here and in a page. */
import type { LinkMemberSource } from "../../../link/check.ts"

/** What a library calls so that a signal can stop it. Its program has it in `tests/programs/linking/core.h`. */
const CHECKPOINT = { module: "env", name: "library_checkpoint" }
/** What the program itself calls for that. */
const CORE_CHECKPOINT = { module: "runtime_proc", name: "signal" }
export const RESERVE = "library_memory"
export const CONSTRUCTORS = "__wasm_call_ctors"

interface Member<Source> extends Omit<LinkMemberSource, "source"> {
  readonly source: Source
}
/** The sources are bytes, or functions that get them. */
export function describeProgram<Source>(
  core: Source,
  libraries: readonly { readonly id: string; readonly source: Source }[],
) {
  const usual = { cooperative: true, initializeMemory: [] } as const
  return {
    // Its own `_start` calls its constructors. Those of its libraries come before that, as on Linux.
    core: { ...usual, id: "core", source: core, checkpoint: CORE_CHECKPOINT, initialize: [] },
    libraries: libraries.map(({ id, source }): Member<Source> => ({
      ...usual,
      id,
      source,
      checkpoint: CHECKPOINT,
      initialize: [CONSTRUCTORS],
    })),
    reserve: RESERVE,
  }
}
