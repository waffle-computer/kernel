/** Runs `expired` after `ms` unless the returned function is called first. */
export type StartTimer = (expired: () => void, ms: number) => () => void

export const hostTimer: StartTimer = (expired, ms) => {
  const timer = setTimeout(expired, ms)
  return () => clearTimeout(timer)
}

export const DEADLINE_LATE: unique symbol = Symbol("late")

/** Settles as `work` does, or with `DEADLINE_LATE` once `ms` pass first. `work` goes on. */
export async function withDeadline<T>(
  work: Promise<T>,
  ms: number,
  startTimer: StartTimer,
): Promise<T | typeof DEADLINE_LATE> {
  const late = Promise.withResolvers<typeof DEADLINE_LATE>()
  const cancel = startTimer(() => late.resolve(DEADLINE_LATE), ms)
  try {
    return await Promise.race([work, late.promise])
  } finally {
    cancel()
  }
}
