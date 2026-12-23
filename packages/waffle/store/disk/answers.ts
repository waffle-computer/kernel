import { Head, StoreErrno as Errno } from "../../kernel/core.ts"
import { Flag, NO_ERROR } from "./head-values.ts"

/** Wait this long before a disk that had no room is asked again, then twice as long, up to the most. */
const RETRY_MS = 1000
const RETRY_MOST_MS = 30_000

/** What programs hear of how saving goes, and when a disk that has refused something is asked again. */
export class Answers {
  /** When to ask the disk again. */
  retryAt = 0
  private retryMs = RETRY_MS
  /** Why the last save did not succeed, or 0. */
  private errno: number = NO_ERROR
  /** The browser may only have ended the file. Until it was asked, no program is told that a write was refused. */
  private isUntold = false
  constructor(private readonly w: Int32Array) {}

  /** The disk did not take a commit, or has no room for more. It is asked again at `retryAt`. */
  get isRefusing(): boolean {
    return this.w[Head.FULL] !== 0 && this.w[Head.FAILED] === 0
  }
  /** Why the last save did not succeed, or why none will any more. 0 when nothing is wrong. Programs hear of it from `tell`. */
  get refusal(): number {
    return this.w[Head.FAILED] === 0 ? this.errno : this.w[Head.SYNC_ERRNO]!
  }
  /** The disk did not take the last save, so nothing is written before the next try. */
  get isRefused(): boolean {
    return this.refusal !== NO_ERROR
  }

  saved(): void {
    this.errno = NO_ERROR
  }
  refused(errno: number): void {
    this.errno = errno
    this.isUntold = true
  }

  /** Let calls that add something fail with `errno`, or go on. `canHelp`: blocks only wait to be free. */
  refuse(errno: number, canHelp: boolean): void {
    const { w } = this
    // A disk that has failed for good says that, and not that it is full.
    if (w[Head.FAILED] !== 0) return
    // As long as something only waits to be free, whoever wants to write has to ask, and gets it flushed.
    const canAsk = errno === Errno.NOSPC && canHelp
    w[Head.FULL_AT] = Atomics.load(w, Head.CHANGES) - (canAsk ? 1 : 0)
    Atomics.store(w, Head.FULL, errno)
  }
  planRetry(): void {
    if (!this.isRefusing) {
      this.retryMs = RETRY_MS
      return
    }
    this.retryAt = performance.now() + this.retryMs
    this.retryMs = Math.min(this.retryMs * 2, RETRY_MOST_MS)
  }

  /**
   * With nothing changed, a sync answers by itself, unless it is told here that something is still on its way. A call that
   * finds the disk full does the same.
   */
  tellClean(isWritten: boolean): void {
    const isClean = isWritten && !this.isUntold
    Atomics.store(this.w, Head.COMMITTING, isClean ? Flag.DOWN : Flag.UP)
  }

  /** Tell every sync up to number `want` how the last save went. Before it says that a write was refused, the browser was asked. */
  tell(want: number, isWritten: boolean): number {
    const { w, errno } = this
    const isWaitedFor = want !== Atomics.load(w, Head.SYNC_DONE)
    // A program may not have read yet that its own sync went well. It must not hear of a later save that no sync asked for.
    if (w[Head.FAILED] === 0 && (isWaitedFor || errno === NO_ERROR))
      Atomics.store(w, Head.SYNC_ERRNO, errno)
    this.isUntold = false
    this.tellClean(isWritten)
    Atomics.store(w, Head.SYNC_DONE, want)
    Atomics.notify(w, Head.SYNC_DONE)
    return 0 - this.refusal
  }
}
