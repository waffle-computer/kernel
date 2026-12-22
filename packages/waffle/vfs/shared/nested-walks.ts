import { bytesEqual } from "../bytes.js"
import type { ExistingTarget, ExpandedNames, WalkStop } from "../engine-helpers.js"
import type { CallerContext } from "../types.js"

interface NestedWalk {
  readonly path: Uint8Array
  readonly caller: CallerContext
  target?: Promise<ExistingTarget>
  /** The missing name that ended the walk. The outer walk may create it. */
  stop?: WalkStop
}

/** Walks a path from its start or, given `stop`, on from there. A missing name goes to `onMissing`. */
type StartWalk = (
  stop: WalkStop | undefined,
  onMissing: (stop: WalkStop) => void,
) => Promise<ExistingTarget>

/**
 * The walks one path walk has started to find `/etc` and `/usr/share`, each done once. A nested
 * walk can follow as many links as the outer one, and links choose how often the outer one asks,
 * so repeating it would multiply the two. It must not outlive the walk it belongs to.
 *
 * An outer walk only ever adds directories, at names that were missing. So a path that was found
 * stays found, and one that ended at a missing name goes on from there when it is asked for again.
 */
export class NestedWalks {
  /** One per path and caller the lookups ask about, so never more than a few. */
  private done: NestedWalk[] = []

  /** `expanded` is the outer walk's count, which these walks add to. */
  constructor(readonly expanded?: ExpandedNames) {}

  resolve(path: Uint8Array, caller: CallerContext, walk: StartWalk): Promise<ExistingTarget> {
    const known = this.done.find((one) => one.caller === caller && bytesEqual(one.path, path))
    if (known?.target && !known.stop) return known.target
    const nested: NestedWalk = known ?? { path, caller }
    if (!known) this.done.push(nested)
    const from = nested.stop
    nested.stop = undefined
    nested.target = walk(from, (stop) => {
      nested.stop = stop
    })
    return nested.target
  }

  /** The tree changed under the outer walk, which starts over. */
  forget(): void {
    this.done = []
  }
}
