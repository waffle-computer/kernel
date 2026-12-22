/** A teardown that runs every step, also after one throws, and then reports what failed. */
export class Teardown {
  private readonly failures: unknown[] = []

  attempt(step: () => void): void {
    try {
      step()
    } catch (error) {
      this.failures.push(error)
    }
  }

  /** Throw the one failure as it is, or several together under `message`. */
  finish(message: string): void {
    if (this.failures.length === 1) throw this.failures[0]
    if (this.failures.length > 1) throw new AggregateError(this.failures, message)
  }
}
