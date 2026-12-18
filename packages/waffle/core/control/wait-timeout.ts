import { NumberConstructor } from "../../proc/intrinsics/core.ts"

const NS_PER_MS = 1e6
/** V8 bug: `Atomics.wait` with a timeout of exactly 2^63 ns returns "timed-out" at once. */
const OVERFLOWING_WAIT_MS = 2 ** 63 / NS_PER_MS

/**
 * A guest's nanosecond timeout as the milliseconds `Atomics.wait` takes; negative waits forever.
 * The longest signed 64-bit timeouts, over 292 years, round to the one V8 gets wrong, so they wait
 * forever too. The comparison is on the rounded milliseconds because several timeouts share them.
 */
export function hostWaitMs(ns: bigint): number {
  if (ns < 0n) return Infinity
  const ms = NumberConstructor(ns) / NS_PER_MS
  return ms >= OVERFLOWING_WAIT_MS ? Infinity : ms
}
