/**
 * What `work` answers, or nothing as soon as `signal` is aborted. The work itself goes on then, so it has to clean up after
 * itself, and nobody hears how it ends.
 */
export async function unless<T>(signal: AbortSignal, work: Promise<T>): Promise<T | undefined> {
  const { promise: stopped, resolve } = Promise.withResolvers<undefined>()
  const stop = (): void => resolve(undefined)
  if (signal.aborted) stop()
  signal.addEventListener("abort", stop)
  try {
    return await Promise.race([stopped, work])
  } finally {
    signal.removeEventListener("abort", stop)
  }
}
