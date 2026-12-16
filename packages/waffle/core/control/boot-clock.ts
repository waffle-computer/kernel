import { BigIntConstructor } from "../../proc/intrinsics/core.js"

/**
 * The runtime's one boot clock. The page captures the boot epoch once, when the runtime starts,
 * on the timeline every realm's `performance.timeOrigin` shares. Each runtime Worker installs it
 * from its start message before it serves a request or runs guest code, so guest
 * `CLOCK_MONOTONIC`, `/proc` uptime, process start times and every timer count from the same
 * zero. A realm with no runtime, such as a unit test's, counts from its own origin.
 */

// The host's own clock, taken before anything runs: the browser engine (engine-host.js) replaces
// globalThis.performance with the runtime's polyfill, which calls back into clock_time_get.
const perfNow = performance.now.bind(performance)
const timeOrigin = performance.timeOrigin
const NS_PER_MS = 1_000_000n
const NS_PER_MS_NUMBER = 1e6
/** Up to here, a millisecond reading times 1e6 is still an exact integer number of nanoseconds. */
const MAX_EXACT_MS = Number.MAX_SAFE_INTEGER / NS_PER_MS_NUMBER
const floor = Math.floor
const round = Math.round

/** A reading on the shared timeline, in milliseconds, as integer nanoseconds. */
function nanoseconds(ms: number): bigint {
  const whole = floor(ms)
  return (
    BigIntConstructor(whole) * NS_PER_MS + BigIntConstructor(round((ms - whole) * NS_PER_MS_NUMBER))
  )
}

/**
 * A `performance.now()` reading as integer nanoseconds: one BigInt for the first 104 days of a
 * realm's life, the exact split after that. Every clock read takes this path.
 */
function sinceOriginNs(ms: number): bigint {
  if (ms < MAX_EXACT_MS) return BigIntConstructor(round(ms * NS_PER_MS_NUMBER))
  return nanoseconds(ms)
}

const originNs = nanoseconds(timeOrigin)
let epochNs = originNs
/** This realm's origin minus the epoch: what a `performance.now()` reading is offset by. */
let offsetNs = 0n
let lastNs = 0n

/**
 * Now on the timeline every realm shares, in nanoseconds since the Unix epoch: `CLOCK_REALTIME`,
 * and the page's boot epoch when it creates a runtime.
 */
export function unixNowNs(): bigint {
  return originNs + sinceOriginNs(perfNow())
}

/** Count this realm's clock from the runtime's boot epoch. A new epoch is a new boot. */
export function installBootEpoch(epoch: bigint): void {
  if (typeof epoch !== "bigint" || epoch <= 0n) {
    throw new RangeError("boot epoch must be a positive nanosecond count")
  }
  if (epoch === epochNs) return
  epochNs = epoch
  offsetNs = originNs - epoch
  lastNs = 0n
}

/** Boot, in nanoseconds since the Unix epoch. */
export function bootEpochNs(): bigint {
  return epochNs
}

/**
 * Nanoseconds since boot: `CLOCK_MONOTONIC` and `CLOCK_BOOTTIME`. Never negative and never below
 * this realm's previous reading.
 */
export function sinceBootNs(): bigint {
  const now = offsetNs + sinceOriginNs(perfNow())
  if (now > lastNs) lastNs = now
  return lastNs
}

/** What kernel tables and `/proc` read. Tests pass a fixed clock. */
export interface BootClock {
  /** Milliseconds since boot. */
  sinceBoot(): number
  /** Boot, in milliseconds since the Unix epoch. */
  readonly bootEpochMs: number
}

/** This realm's boot clock, read at each use, so a table built before the epoch arrives sees it. */
export const bootClock: BootClock = {
  sinceBoot: () => Number(sinceBootNs()) / NS_PER_MS_NUMBER,
  get bootEpochMs() {
    return Number(epochNs) / NS_PER_MS_NUMBER
  },
}
