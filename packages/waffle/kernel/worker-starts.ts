/** Whether and when the page can start another Worker, after one was lost or could not be started. */

const FIRST_PAUSE_MS = 250
const MOST_PAUSE_MS = 10_000

/**
 * The next Worker could end the same way, so it comes after a pause, and that doubles each time. It is short again once a Worker has
 * lived for longer than the longest one. A page never stops trying: what was missing, such as memory or a script, may be there again.
 */
export class WorkerStarts {
  private isOver = false
  /** Starts that have failed since the last one that didn't. */
  failures = 0
  /** Workers that were lost or could not be started, without one in between that has lived for long. */
  private row = 0
  private pauseMs = 0
  private nextAt = -Infinity
  /** Since when a Worker lives that came after the last one of the row. */
  private livesSince = Infinity

  get isPossible(): boolean {
    return !this.isOver && performance.now() >= this.nextAt
  }
  /** When the pause ends, by `performance.now`. */
  get possibleAt(): number {
    return this.nextAt
  }
  /** That alone doesn't end a row: it may be gone in a moment. */
  succeeded(): void {
    this.failures = 0
    this.livesSince = Math.min(this.livesSince, performance.now())
  }
  /** What to tell of a start that failed, as `lost` does. */
  failed(error: unknown): unknown {
    this.failures++
    return this.lost(error)
  }
  /** Begins the pause after a Worker was lost. Answers what to tell of it: of a row the first one, and then one for each longest pause. */
  lost(error: unknown): unknown {
    const now = performance.now()
    if (now - this.livesSince > MOST_PAUSE_MS) this.row = this.pauseMs = 0
    this.livesSince = Infinity
    this.row++
    // None is started in a pause, so this one is older, and has ended with the one before it.
    if (now < this.nextAt) return undefined
    this.pauseMs = Math.min(MOST_PAUSE_MS, this.pauseMs * 2 || FIRST_PAUSE_MS)
    this.nextAt = now + this.pauseMs
    if (this.row === 1) return error
    if (this.pauseMs < MOST_PAUSE_MS) return undefined
    const reason = error instanceof Error ? error.message : String(error)
    return new Error(
      `${this.row} Workers in a row have ended or could not be started. The last one: ${reason}`,
      { cause: error },
    )
  }
  /** No Worker can be started any more. */
  giveUp(): void {
    this.isOver = true
  }
}
