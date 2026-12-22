/**
 * Run every step in order, also after one throws. One failure is then thrown as it is, several
 * together as an `AggregateError` under `message`.
 */
export function runAll(message: string, steps: Iterable<() => void>): void {
  const failures: unknown[] = []
  for (const step of steps) {
    try {
      step()
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, message)
}

/** Report `error` as a throwing event listener's is: to the page, not to whoever caused the event. */
export function reportLater(error: unknown): void {
  queueMicrotask(() => {
    throw error
  })
}

/** Undo what `error` interrupted, then throw it, together with whatever the undoing raised. */
export function undoAfter(error: unknown, message: string, steps: readonly (() => void)[]): never {
  const report = (): void => {
    throw error
  }
  runAll(message, [report].concat(steps))
  throw error
}
