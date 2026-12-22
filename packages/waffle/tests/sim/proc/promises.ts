import type { World } from "../simulator.ts"

/** What the code under test told a model broke a promise. */
export class BrokenPromise extends Error {
  override readonly name = "BrokenPromise"
  constructor(
    readonly check: string,
    /** The same words for the same defect, so that a failure stays the same while it is shrunk. */
    readonly why: string,
    /** Who and what, in this run. */
    readonly detail = "",
  ) {
    super(`${why}: ${detail}`)
  }
}

function brokenPromiseOf(read: () => void): BrokenPromise | undefined {
  try {
    read()
    return undefined
  } catch (error) {
    if (error instanceof BrokenPromise) return error
    throw error
  }
}

/** Report the promise that `read` finds broken, and that all the others of `checks` hold. */
export function checkPromises(
  world: World,
  checks: readonly string[],
  read: () => void,
  heard: string,
): void {
  const broken = brokenPromiseOf(read)
  const detail = broken ? `${broken.detail}\n${heard}` : ""
  for (const check of checks)
    world.always(check, broken?.check !== check, broken?.why ?? "", detail)
}
