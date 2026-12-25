/** How the libraries of our C programs are described for the join, here and in a page. */
import type { LinkMemberSource } from "../../../link/check.ts"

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
  return {
    // Its own `_start` calls its constructors. Those of its libraries come before that, as on Linux.
    core: { id: "core", source: core, initializeMemory: [], initialize: [] },
    libraries: libraries.map(({ id, source }): Member<Source> => ({
      id,
      source,
      initializeMemory: [],
      initialize: [CONSTRUCTORS],
    })),
    reserve: RESERVE,
  }
}
