/**
 * Strictly pure timer arithmetic shared by `proc/owner/timers.ts` and `vfs/kernel/timerfd.ts`.
 * Contains zero host `setTimeout`/`clearTimeout` scheduling and zero `proc/` imports.
 */

export const NS_PER_US = 1_000n
const NS_PER_MS = 1_000_000n
export const NS_PER_SEC = 1_000_000_000n
export const US_PER_SEC = 1_000_000n
const MAX_HOST_TIMEOUT_MS = 0x7fffffff

const MAX_HOST_TIMEOUT_MS_BIGINT = BigInt(MAX_HOST_TIMEOUT_MS)

export interface TimespecParts {
  readonly sec: bigint
  readonly nsec: number
}

export interface ItimerspecParts {
  readonly intervalSec: bigint
  readonly intervalNsec: number
  readonly valueSec: bigint
  readonly valueNsec: number
}

export interface ValidatedItimerspec {
  readonly valueNs: bigint
  readonly intervalNs: bigint
}

export interface PeriodicAdvance {
  readonly extraTicks: bigint
  readonly nextDeadlineNs: bigint
}

/** Validate a POSIX `timespec` and convert to nanoseconds, or return `null` if invalid. */
export function validateTimespecNs(sec: bigint, nsec: number): bigint | null {
  if (sec < 0n || !Number.isInteger(nsec) || nsec < 0 || nsec >= 1_000_000_000) return null
  return sec * NS_PER_SEC + BigInt(nsec)
}

/** Validate a POSIX `itimerspec` pair, returning `{ valueNs, intervalNs }` or `null` if invalid. */
export function validateItimerspec(spec: ItimerspecParts): ValidatedItimerspec | null {
  const valueNs = validateTimespecNs(spec.valueSec, spec.valueNsec)
  if (valueNs === null) return null
  const intervalNs = validateTimespecNs(spec.intervalSec, spec.intervalNsec)
  if (intervalNs === null) return null
  return { valueNs, intervalNs }
}

/** Split a non-negative nanosecond duration into `{ sec, nsec }`. */
export function nsToTimespec(ns: bigint): TimespecParts {
  if (ns <= 0n) return { sec: 0n, nsec: 0 }
  return { sec: ns / NS_PER_SEC, nsec: Number(ns % NS_PER_SEC) }
}

/**
 * Translate a monotonic absolute timestamp from the caller Worker's `performance.timeOrigin`
 * into the owning Worker's `CLOCK_MONOTONIC` epoch.
 */
export function translateMonoNs(
  absNs: bigint,
  callerMonoOriginNs: bigint,
  ownerMonoOriginNs: bigint,
): bigint {
  return absNs + (callerMonoOriginNs - ownerMonoOriginNs)
}

/**
 * Compute extra periodic expirations past `deadlineNs` at `nowNs` and the next future deadline.
 * Assumes `intervalNs > 0n` and the initial expiration at `deadlineNs` has already been counted.
 */
export function computePeriodicAdvance(
  deadlineNs: bigint,
  intervalNs: bigint,
  nowNs: bigint,
): PeriodicAdvance {
  const extraTicks = nowNs >= deadlineNs ? (nowNs - deadlineNs) / intervalNs : 0n
  const nextDeadlineNs = deadlineNs + (extraTicks + 1n) * intervalNs
  return { extraTicks, nextDeadlineNs }
}

/**
 * Convert a remaining nanosecond duration into the next host `setTimeout` chunk delay in ms,
 * rounding up to whole milliseconds and capping at `maxDelayMs` (default `0x7fffffff`).
 */
export function nextChunkDelayMs(
  remainingNs: bigint,
  maxDelayMs: number = MAX_HOST_TIMEOUT_MS,
): number {
  if (remainingNs <= 0n) return 0
  const msBig = (remainingNs + NS_PER_MS - 1n) / NS_PER_MS
  const cap = maxDelayMs === MAX_HOST_TIMEOUT_MS ? MAX_HOST_TIMEOUT_MS_BIGINT : BigInt(maxDelayMs)
  return msBig > cap ? maxDelayMs : Number(msBig)
}
