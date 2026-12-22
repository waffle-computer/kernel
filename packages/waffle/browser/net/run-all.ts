/** Run every step in order, also after one throws, and then throw what they threw. */
export function runAll(message: string, steps: Iterable<() => void>): void {
  let failures: Failures | undefined
  for (const step of steps) {
    try {
      step()
    } catch (error) {
      failures ??= new Failures()
      failures.add(error)
    }
  }
  failures?.rethrow(message)
}

/** How many errors one `Failures` keeps. Callbacks that call each other can throw without end. */
export const KEPT_FAILURES = 16

/** What callbacks threw: the first few errors, and how many followed. */
export class Failures {
  private readonly kept: unknown[] = []
  private dropped = 0

  add(error: unknown): void {
    if (this.kept.length < KEPT_FAILURES) this.kept.push(error)
    else this.dropped++
  }

  /** Throw one error as it is, and several as an `AggregateError`. */
  rethrow(message: string): never {
    if (this.kept.length === 1) throw this.kept[0]
    const more = this.dropped > 0 ? ` (and ${this.dropped} more errors)` : ""
    throw new AggregateError(this.kept, message + more)
  }
}

/** Undo what `error` interrupted, then throw it, together with whatever the undoing raised. */
export function undoAfter(error: unknown, message: string, steps: readonly (() => void)[]): never {
  const report = (): void => {
    throw error
  }
  runAll(message, [report].concat(steps))
  throw error
}
