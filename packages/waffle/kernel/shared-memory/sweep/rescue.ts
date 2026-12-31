import { EIO } from "../../../core/control/errno.ts"
import { Answer, type RustCore } from "../../core.ts"
import { MappingCalls, type Pages } from "../calls.ts"

export type SavePages = (
  caller: number,
  part: number,
  action: Pages,
  first: number,
  count: number,
  stamp: bigint,
) => number

/**
 * The calls of one last save after the disk is gone. A page of the file that only the disk had takes its bytes along, and all others
 * still go to the file. `Saved` never says that they have all arrived.
 */
export class Rescue {
  /** So many pages were lost. */
  lost = 0
  /** What the pass covers. Only while nothing newer has come may the rest be given up. */
  stamp = 0n
  readonly calls: MappingCalls

  /** `buffer`: what it saves. The next part with the same number has another one, and loses nothing. */
  constructor(
    core: Pick<RustCore, "kernel" | "stage" | "whole">,
    readonly buffer: SharedArrayBuffer,
  ) {
    const save = core.kernel.mapping_pages as SavePages
    const mapping_pages: SavePages = (caller, part, action, first, count, stamp) => {
      this.stamp = stamp
      const isEnd = count === 0
      if (isEnd && this.lost > 0) return Answer.DONE
      const done = save(caller, part, action, first, count, stamp)
      if (isEnd || done !== -EIO) return done
      this.lost += count
      return count
    }
    this.calls = new MappingCalls({
      kernel: { ...core.kernel, mapping_pages },
      stage: core.stage,
      whole: (work) => core.whole(work),
    })
  }
}
