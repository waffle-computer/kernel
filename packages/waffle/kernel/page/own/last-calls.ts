/**
 * How long the page's calls about files may still wait once the end of their runtime has begun. The page's hooks use files then,
 * and calls from before may be open. But no end may wait for good: for a disk that hangs, for a Worker that keeps the lock, or
 * for a volume that the page has given away and doesn't take back any more. This is the only limit for such calls.
 */
import { isAway } from "../../../store/disk/disk-hold.ts"
import { Errno, VfsErrnoError } from "../../../vfs/errno.ts"

export class LastCalls {
  private endedAt = Infinity
  /** One has waited for all of `limitMs`. What it waited for won't come for the others either. */
  private isHopeless = false

  /** `w` are the words of the files. One of `ends` is aborted when the runtime begins to end, or its start is given up. */
  constructor(
    private readonly w: Int32Array,
    private readonly limitMs: number,
    ...ends: readonly AbortSignal[]
  ) {
    const begin = (): void => void (this.endedAt = Math.min(this.endedAt, performance.now()))
    for (const signal of ends) signal.addEventListener("abort", begin, { once: true })
    if (ends.some(({ aborted }) => aborted)) begin()
  }

  /**
   * One step of a call, for `Files.patient`, which does it again until it need not wait. Each is tried at least once, and has its
   * own time, so a slow hook takes none from the files that it needs later.
   */
  step(work: () => number): () => number {
    const mustGoOn = this.waiting()
    let isTried = false
    let needsDisk = false
    return () => {
      if (isTried) mustGoOn(needsDisk)
      isTried = true
      // It throws when the lock is taken. When it answers and is asked again, the disk has to bring something.
      needsDisk = false
      const result = work()
      needsDisk = true
      return result
    }
  }
  /** For one wait: the answer throws when that has lasted too long. */
  waiting(): (needsDisk: boolean) => void {
    const began = performance.now()
    return (needsDisk) => {
      const waited = performance.now() - Math.max(began, this.endedAt)
      if (waited < 0) return
      if (needsDisk && isAway(this.w)) throw canceled()
      if (!this.isHopeless && waited < this.limitMs) return
      this.isHopeless = true
      throw canceled()
    }
  }
}
/** What a call about a file ends with when the runtime does. */
export const canceled = (): VfsErrnoError =>
  new VfsErrnoError(Errno.ECANCELED, "Runtime is disposed")
