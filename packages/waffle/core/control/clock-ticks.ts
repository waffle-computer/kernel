/** Linux USER_HZ, also sysconf(_SC_CLK_TCK) in the guest. */
export const CLOCK_TICKS_PER_SECOND = 100
export const MS_PER_SECOND = 1000
const MICROS_PER_MS = 1000
export const MICROS_PER_TICK = (MS_PER_SECOND / CLOCK_TICKS_PER_SECOND) * MICROS_PER_MS
export const NS_PER_MICRO = 1000n
const toBigInt = BigInt
const floor = Math.floor
const isFiniteNumber = Number.isFinite
const round = Math.round

export function clockTicks(ms: number): number {
  return floor((ms * CLOCK_TICKS_PER_SECOND) / MS_PER_SECOND)
}

/** Whole microseconds of a `performance.now()` reading, so differences of readings add up exactly. */
export function wholeMicros(ms: number): number {
  return round(ms * MICROS_PER_MS)
}

/** Whole non-negative microseconds since boot as a BigInt, clamped at zero. */
export function wholeMicrosBigInt(ms: number): bigint {
  const micros = wholeMicros(ms)
  if (!isFiniteNumber(micros) || micros <= 0) return 0n
  return toBigInt(micros)
}

/** What a guest reads: CPU time is kept in microseconds, WASI times are nanoseconds. */
export function microsToNs(micros: number): bigint {
  return toBigInt(micros) * NS_PER_MICRO
}

/** The start mark of an image that waits or has no running guest. */
export const NOT_RUNNING_MICROS = 0n
/** Maximum signed non-negative 63-bit microsecond mark. */
const MAX_MARK_MICROS = 0x7fff_ffff_ffff_ffffn

/**
 * When a running image's current stretch began: whole microseconds since boot clamped >= 0,
 * plus one so an active mark never collides with `NOT_RUNNING_MICROS` (`0n`).
 */
export function startMarkMicros(sinceBootMs: number): bigint {
  const micros = wholeMicrosBigInt(sinceBootMs)
  return micros >= MAX_MARK_MICROS ? MAX_MARK_MICROS : micros + 1n
}

/** Whole microseconds elapsed since `mark`, clamped >= 0n. */
export function microsSinceMark(mark: bigint, sinceBootMs: number): bigint {
  if (mark === NOT_RUNNING_MICROS) return 0n
  const nowMark = startMarkMicros(sinceBootMs)
  return nowMark > mark ? nowMark - mark : 0n
}
