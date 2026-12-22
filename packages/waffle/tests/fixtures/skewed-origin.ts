/** The query parameter that tells a skewed Worker entry how far to move its origin, in milliseconds. */
export const SKEW_PARAMETER = "skew"

/** Called after each clock read of a skewed realm. */
let onRead = () => {}

export function observeClockReads(observe: () => void): void {
  onRead = observe
}

/**
 * Give this realm the `performance` a browser gives a Worker whose origin came out `ms` later than
 * its neighbours': it was paused between the browser's two clock reads, or the wall clock was set.
 * Call it before anything that reads `performance` loads.
 */
export function skewOrigin(ms: number): void {
  const native = performance
  globalThis.performance = {
    timeOrigin: native.timeOrigin + ms,
    now: () => {
      onRead()
      return native.now()
    },
  } as Performance
}
