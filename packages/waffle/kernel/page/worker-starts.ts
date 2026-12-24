/** Whether and when the page can start another Worker for programs, after one could not be started. */
import { isFailedAllocation } from "../../proc/intrinsics/host.ts"

const FIRST_PAUSE_MS = 250
const MOST_PAUSE_MS = 30_000
/** The browser tells the page only the text of what went wrong in a Worker. */
const NO_MEMORY = /RangeError|out of memory/i
/** Something in a Worker that the page only has the text of. */
export class WorkerFailure extends Error {}

const isLackOfMemory = (error: unknown): boolean =>
  isFailedAllocation(error) || (error instanceof WorkerFailure && NO_MEMORY.test(error.message))

/**
 * Programs share the Workers that there are for as long as another one can't come. A lack of memory lasts until a Worker ends. Any
 * other failure, such as a script that did not load, may be over in a moment, so the page tries again, later each time.
 */
export class WorkerStarts {
  /** No Worker can be started any more. */
  isOver = false
  private isFull = false
  /** Since the last one that could be started. */
  failures = 0
  private nextAt = -Infinity

  get isPossible(): boolean {
    return !this.isOver && !this.isFull && performance.now() >= this.nextAt
  }
  succeeded(): void {
    this.failures = 0
    this.nextAt = -Infinity
  }
  failed(error: unknown): void {
    if (isLackOfMemory(error)) {
      this.isFull = true
      return
    }
    this.nextAt = performance.now() + Math.min(MOST_PAUSE_MS, FIRST_PAUSE_MS * 2 ** this.failures++)
  }
  /** No Worker can be started any more. */
  giveUp(): void {
    this.isOver = true
  }
  /** A Worker has ended, and its memory is free. */
  freed(): void {
    this.isFull = false
  }
}
