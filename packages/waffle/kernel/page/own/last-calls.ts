/**
 * How long the page's calls about files may still wait once the end of their runtime has begun. The page's hooks use files then,
 * and calls from before may be open. But no end may wait for good: for a disk that hangs, for a Worker that keeps the lock, or
 * for a volume that the page has given away and doesn't take back any more. A runtime has one of these, and `PageFiles` lets no
 * call go around it.
 */
import { isAway } from "../../../store/disk/disk-hold.ts"
import { Errno, VfsErrnoError } from "../../../vfs/errno.ts"
import { changeOrLook } from "../../events/page-waits.ts"

/** Whether one wait has lasted too long. `needsDisk` says what for: for the disk, or for whoever has the lock. */
export type IsTooLate = (needsDisk: boolean) => boolean

/** Whether anybody sees the page says nothing about how often to look once the end has begun. */
const SEEN = Object.assign(new EventTarget(), { hidden: false })

/** A word that somebody else changes from `seen`, and notifies then. */
interface Word {
  readonly w: Int32Array
  readonly at: number
  readonly seen: number
}

export class LastCalls {
  private endedAt = Infinity
  private readonly awaited = new Set<Word>()
  /** One has waited for all of `limitMs`. What it waited for won't come for the others either. */
  private isHopeless = false

  /** One of `ends` is aborted when the runtime begins to end, or its start is given up. */
  constructor(
    private readonly limitMs: number,
    ...ends: readonly AbortSignal[]
  ) {
    const begin = (): void => {
      this.endedAt = Math.min(this.endedAt, performance.now())
      for (const { w, at } of this.awaited) Atomics.notify(w, at)
    }
    for (const signal of ends) signal.addEventListener("abort", begin, { once: true })
    if (ends.some(({ aborted }) => aborted)) begin()
  }

  /**
   * One step of a call, for `patient`, which does it again until it need not wait. Each is tried at least once, and has its
   * own time, so a slow hook takes none from the files that it needs later. `w` are the words of the files.
   */
  step(w: Int32Array, work: () => number): () => number {
    const isTooLate = this.waiting(w)
    let isTried = false
    let needsDisk = false
    return () => {
      if (isTried && isTooLate(needsDisk)) throw canceled()
      isTried = true
      // It throws when the lock is taken. When it answers and is asked again, the disk has to bring something.
      needsDisk = false
      const result = work()
      needsDisk = true
      return result
    }
  }
  /**
   * Until the word has changed, the end begins, or it is time for a look. A hidden page looks seldom, so the end wakes whoever waits
   * here. From then on each wait has a limit, and nobody tells when that is over, so all pages look equally often.
   */
  async change(word: Word, lookMs: number): Promise<void> {
    const { awaited, endedAt } = this
    const page = endedAt === Infinity ? globalThis.document : SEEN
    awaited.add(word)
    await changeOrLook(word.w, word.at, word.seen, lookMs, page)
    awaited.delete(word)
  }
  /** For one wait that begins now. */
  waiting(w: Int32Array): IsTooLate {
    const began = performance.now()
    return (needsDisk) => {
      const waited = performance.now() - Math.max(began, this.endedAt)
      if (waited < 0) return false
      if (needsDisk && isAway(w)) return true
      this.isHopeless ||= waited >= this.limitMs
      return this.isHopeless
    }
  }
}
/** What a call about a file ends with when the runtime does. */
export const canceled = (): VfsErrnoError =>
  new VfsErrnoError(Errno.ECANCELED, "Runtime is disposed")
