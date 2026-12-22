/** Run every step in order, also after one throws, and then throw what they threw. */
export function runAll(message: string, steps: Iterable<() => void>): void {
  const failures: unknown[] = []
  for (const step of steps) {
    try {
      step()
    } catch (error) {
      failures.push(error)
    }
  }
  throwAll(message, failures)
}

/** Throw what was collected: one failure as it is, several as an `AggregateError`, none not at all. */
export function throwAll(message: string, failures: readonly unknown[]): void {
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, message)
}

/** Undo what `error` interrupted, then throw it, together with whatever the undoing raised. */
export function undoAfter(error: unknown, message: string, steps: readonly (() => void)[]): never {
  const report = (): void => {
    throw error
  }
  runAll(message, [report].concat(steps))
  throw error
}
