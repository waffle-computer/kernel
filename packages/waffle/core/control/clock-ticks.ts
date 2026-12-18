/** Linux USER_HZ, also sysconf(_SC_CLK_TCK) in the guest. */
export const CLOCK_TICKS_PER_SECOND = 100
export const MS_PER_SECOND = 1000
const MICROS_PER_MS = 1000
export const MICROS_PER_TICK = (MS_PER_SECOND / CLOCK_TICKS_PER_SECOND) * MICROS_PER_MS
const NS_PER_MICRO = 1000n
const toBigInt = BigInt
const floor = Math.floor
const max = Math.max
const min = Math.min
const round = Math.round

export function clockTicks(ms: number): number {
  return floor((ms * CLOCK_TICKS_PER_SECOND) / MS_PER_SECOND)
}

/** Whole microseconds of a `performance.now()` reading, so differences of readings add up exactly. */
export function wholeMicros(ms: number): number {
  return round(ms * MICROS_PER_MS)
}

/** What a guest reads: CPU time is kept in microseconds, WASI times are nanoseconds. */
export function microsToNs(micros: number): bigint {
  return toBigInt(micros) * NS_PER_MICRO
}

/** The start mark of an image that waits or has no running guest. */
export const NOT_RUNNING = 0
/** Marks stop here after about 497 days of uptime, and then measure nothing. */
const LAST_MARK = 0xffff_ffff

/** When a running image's current stretch began: ticks since boot, plus one so it is never 0. */
export function startMark(sinceBootMs: number): number {
  return min(LAST_MARK, max(0, clockTicks(sinceBootMs)) + 1)
}

/**
 * Whole ticks since `mark`, for a reader in another realm. Clocks of two realms can disagree after
 * the device sleeps, so an image that seems to start in the future has run for no time.
 */
export function ticksSinceMark(mark: number, sinceBootMs: number): number {
  if (mark === NOT_RUNNING) return 0
  return max(0, startMark(sinceBootMs) - mark)
}
