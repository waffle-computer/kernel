/**
 * Share a single dynamic import promise across calls, clearing the pending entry on rejection so a
 * transient load failure can recover on the next call.
 */
export function memoizeLoad<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined
  return () => {
    if (pending) return pending
    const attempt = load().catch((error: unknown) => {
      if (pending === attempt) pending = undefined
      throw error
    })
    pending = attempt
    return attempt
  }
}
