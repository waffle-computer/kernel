/**
 * Throw what failed: a lone cause as it is, so its code and message reach the caller, and several
 * as one error naming each. Steps that failed for one cause share its error, which counts once.
 */
export function throwFailures(failures: readonly unknown[], message: string): void {
  const causes = Array.from(new Set(failures))
  if (causes.length === 0) return
  if (causes.length === 1) throw causes[0]
  throw new AggregateError(causes, `${message}: ${causes.map(causeMessage).join("; ")}`)
}

function causeMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
