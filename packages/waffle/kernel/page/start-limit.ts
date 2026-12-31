/** How long a start waits for what may never come: a Worker that the browser has ended in silence, or an answer of the server. */

/**
 * That is loading a script, over a slow line too. It is counted in short looks, because time also passes while the browser has
 * stopped the page.
 */
const START_LIMIT_MS = 20_000
const LOOKS = 20
/** Each start that fails gives the next one twice as long, up to this many times. A line that is slower than that has to get there too. */
const MOST_DOUBLINGS = 4

export interface StartLimit {
  /** How many starts have failed just before this one. */
  readonly failures?: number
  /** Another limit, for a test. */
  readonly limitMs?: number
}
export class TookTooLong extends Error {}

/** Runs while a start waits, and says so when nothing has come for too long. */
export class StartClock {
  private looks = 0
  private readonly late = Promise.withResolvers<never>()
  private readonly timer: ReturnType<typeof setInterval>
  /** `from`: what it waits for, as the error says it. No time passes while `isMissing` says that nothing has to come. */
  constructor(
    from: string,
    { failures = 0, limitMs = START_LIMIT_MS }: StartLimit = {},
    isMissing = (): boolean => true,
  ) {
    const allMs = limitMs * 2 ** Math.min(failures, MOST_DOUBLINGS)
    this.timer = setInterval(() => {
      if (!isMissing()) return this.moved()
      if (++this.looks < LOOKS) return
      this.late.reject(new TookTooLong(`nothing came from ${from} for ${allMs / 1000} s`))
    }, allMs / LOOKS)
  }
  /** Something has come, so what is missing gets as long again. */
  readonly moved = (): void => void (this.looks = 0)
  /** For whoever doesn't wait for the end of `wait`. */
  stop(): void {
    clearInterval(this.timer)
  }
  /** Answers as `work` does, or fails with `TookTooLong`. The clock stops with it. */
  async wait<T>(work: Promise<T>): Promise<T> {
    try {
      return await Promise.race([work, this.late.promise])
    } finally {
      this.stop()
    }
  }
}
/** `work`, as `StartClock.wait` answers for it. */
export const within = <T>(work: Promise<T>, from: string, limit?: StartLimit): Promise<T> =>
  new StartClock(from, limit).wait(work)
/** After a Worker that stayed silent, the next one mostly comes. `start` has to end the first one, and gets longer for the other. */
export async function withSecond<T>(
  start: (limit: StartLimit) => Promise<T>,
  limit: StartLimit = {},
): Promise<T> {
  try {
    return await start(limit)
  } catch (error) {
    if (!(error instanceof TookTooLong)) throw error
    return start({ ...limit, failures: (limit.failures ?? 0) + 1 })
  }
}
