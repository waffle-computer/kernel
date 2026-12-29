/** A run with an empty or unbounded loop must never report success. */
export function positiveCount(given: string | number, what: string): number {
  const count = Number(given)
  if (!Number.isSafeInteger(count) || count < 1) throw new Error(`expected a positive ${what}`)
  return count
}
