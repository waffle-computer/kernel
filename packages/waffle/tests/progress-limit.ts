/**
 * The result of `start`, or an error that names `label` once `limitMs` pass without progress. The
 * time starts again at each call of the `progress` that `start` gets, so work of many steps can take
 * as long as it needs while a hang still ends.
 */
export async function withinProgressLimit<T>(
  label: string,
  limitMs: number,
  start: (progress: () => void) => Promise<T>,
): Promise<T> {
  const hung = Promise.withResolvers<never>()
  const timer = setTimeout(
    () => hung.reject(new Error(`${label}: no progress for ${limitMs / 1000} s`)),
    limitMs,
  )
  try {
    return await Promise.race([start(() => timer.refresh()), hung.promise])
  } finally {
    clearTimeout(timer)
  }
}
