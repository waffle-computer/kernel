/** How long a write refused for a failed commit leaves the disk alone, if nothing else changed. */
const RETRY_FOR_WRITE_MS = 1_000

/** The last commit failed without faulting the volume, and its writes wait in memory. */
export class FailedCommit {
  private readonly failedAt = performance.now()
  private changed = false

  constructor(readonly cause: unknown) {}

  /** An operation was applied since, such as a delete: the next commit may need less room. */
  noteChange(): void {
    this.changed = true
  }

  /**
   * Whether a write that adds data is worth another commit, which writes everything unsaved again.
   * A program that ignores the refusal and keeps writing would otherwise repeat that every time.
   */
  retryDueForWrite(): boolean {
    return this.changed || performance.now() - this.failedAt >= RETRY_FOR_WRITE_MS
  }
}
