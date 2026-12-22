import { bytesEqual } from "../bytes.js"
import type { CallerContext } from "../types.js"

interface NestedWalk<Target> {
  readonly path: Uint8Array
  readonly caller: CallerContext
  readonly target: Promise<Target>
}

/**
 * The walks one path walk has started to find `/etc` and `/usr/share`, each done once. A nested
 * walk can follow as many links as the outer one, and links choose how often the outer one asks,
 * so repeating it would multiply the two. It must not outlive the walk it belongs to.
 */
export class NestedWalks<Target> {
  /** One per path and caller the lookups ask about, so never more than a few. */
  private done: NestedWalk<Target>[] = []

  resolve(
    path: Uint8Array,
    caller: CallerContext,
    walk: (path: Uint8Array, caller: CallerContext) => Promise<Target>,
  ): Promise<Target> {
    const known = this.done.find((one) => one.caller === caller && bytesEqual(one.path, path))
    if (known) return known.target
    const target = walk(path, caller)
    this.done.push({ path, caller, target })
    return target
  }

  /** The outer walk changed the tree itself: a path that was missing may exist now. */
  forget(): void {
    this.done = []
  }
}
