import type { PartRows } from "../../tables/part-rows.ts"

/** A part that could not be saved is tried again after this long. */
export const RETRY_MS = 5000

interface Failure {
  readonly at: number
  readonly inode: number
}

/**
 * When parts could not be saved the last time. Once such a part has gone its number can belong to one of another file, which has not
 * failed and waits for nothing.
 */
export class FailedParts {
  private readonly last = new Map<number, Failure>()
  constructor(private readonly rows: PartRows) {}

  note(part: number): void {
    this.last.set(part, { at: performance.now(), inode: this.rows.inodeOf(part) })
  }
  forget(part: number): void {
    this.last.delete(part)
  }
  /** Whether it is time for its next try. */
  isInTurn(part: number, retryMs = RETRY_MS): boolean {
    const failure = this.last.get(part)
    if (!failure || !this.rows.isOf(part, failure.inode)) return true
    return performance.now() - failure.at >= retryMs
  }
}
