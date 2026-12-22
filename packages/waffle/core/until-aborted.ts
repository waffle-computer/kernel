/** Waits for `work`, or rejects as soon as `signal` aborts. The work itself goes on. */
export async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  const stopped = Promise.withResolvers<never>()
  const cancel = () => stopped.reject(signal.reason)
  signal.addEventListener("abort", cancel, { once: true })
  try {
    return await Promise.race([work, stopped.promise])
  } finally {
    signal.removeEventListener("abort", cancel)
  }
}
