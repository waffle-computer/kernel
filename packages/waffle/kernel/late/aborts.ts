/**
 * `work` with a signal of its own, which is aborted as soon as one of `signals` is, also long after `work` is done. It is aborted
 * too when `work` fails. Nobody waits for `work` then. No `AbortSignal.any`: WebKit keeps a page for good that listens to one.
 */
export async function unlessAnyAborted<T>(
  signals: readonly AbortSignal[],
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  for (const signal of signals) signal.throwIfAborted()
  const either = new AbortController()
  const forgets = signals.map((signal) => {
    const stop = (): void => either.abort(signal.reason)
    signal.addEventListener("abort", stop, { once: true })
    return (): void => signal.removeEventListener("abort", stop)
  })
  try {
    return await unlessAborted(work(either.signal), either.signal)
  } catch (error) {
    for (const forget of forgets) forget()
    either.abort(error)
    throw error
  }
}
/** `work`, or the signal's reason as soon as it is aborted. The work itself goes on then, and what comes of it is dropped. */
export async function unlessAborted<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return work
  work.catch(() => {})
  signal.throwIfAborted()
  const { promise, reject } = Promise.withResolvers<never>()
  const stop = (): void => reject(signal.reason)
  signal.addEventListener("abort", stop, { once: true })
  try {
    return await Promise.race([work, promise])
  } finally {
    signal.removeEventListener("abort", stop)
  }
}
