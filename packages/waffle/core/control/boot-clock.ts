import { BigIntConstructor } from "../../proc/intrinsics/core.js"
import { ClockOffset } from "./clock-offset.js"

/**
 * The runtime's one boot clock. The page captures the boot epoch once, when the runtime starts.
 * Each runtime Worker installs it from its start message before it serves a request or runs guest
 * code, so guest `CLOCK_MONOTONIC`, `/proc` uptime, process start times and every timer count from
 * the same zero. A realm with no runtime, such as a unit test's, counts from its own origin.
 *
 * `performance.timeOrigin` places a realm's readings on the epoch's timeline only roughly. Chromium
 * and WebKit derive it from one wall-clock and one monotonic reading taken separately for each
 * realm, so a thread paused between the two is off by the pause for life, and a wall clock that was
 * set, or that ran on while the machine slept, moves every later Worker. The filesystem kernel's
 * clock is therefore the reference: the process owner and each guest Worker compare theirs with it
 * over shared memory once (`alignBootClock`), and every read after that is local.
 */

// The host's own clock, taken before anything runs: the browser engine (engine-host.js) replaces
// globalThis.performance with the runtime's polyfill, which calls back into clock_time_get.
const perfNow = performance.now.bind(performance)
const timeOrigin = performance.timeOrigin
const NS_PER_MS = 1_000_000n
const NS_PER_MS_NUMBER = 1e6
/** Up to here, a millisecond reading times 1e6 is still an exact integer number of nanoseconds. */
const MAX_EXACT_MS = Number.MAX_SAFE_INTEGER / NS_PER_MS_NUMBER
/**
 * A realm whose origin disagrees with the boot clock by less than this was paused between two clock
 * reads; by more, the wall clock itself was changed since boot and the realm's origin is the newer.
 */
const WALL_CHANGE_NS = 100_000_000n
/**
 * How long a launch goes on asking a kernel too busy to answer quickly. The clock is then as close
 * as the best answers allow.
 */
const LAUNCH_BUDGET_NS = 5_000_000n
/**
 * The same for the process owner. Only timer requests wait for it, and its clock serves every
 * process until the runtime ends.
 */
const OWNER_BUDGET_NS = 100_000_000n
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
/** What a `performance.now()` reading is offset by for the wall clock. */
let unixOriginNs = originNs
let lastNs = 0n
/** An installed epoch counts from this realm's own origin until it is compared with the kernel. */
let compared = true
/** The most this realm can be off the kernel's clock, by its own comparison. */
let errorNs: bigint | undefined

/**
 * Now in nanoseconds since the Unix epoch: `CLOCK_REALTIME`, and the page's boot epoch when it
 * creates a runtime.
 */
export function unixNowNs(): bigint {
  return unixOriginNs + sinceOriginNs(perfNow())
}

/** Offset the monotonic clock, and the wall clock with it unless the wall clock was changed. */
function setOffset(offset: bigint): void {
  offsetNs = offset
  lastNs = 0n
  const origin = epochNs + offset
  const moved = origin - originNs
  unixOriginNs = moved < WALL_CHANGE_NS && moved > -WALL_CHANGE_NS ? origin : originNs
}

/** This realm's reading before the monotonic guard. */
function reading(): bigint {
  return offsetNs + sinceOriginNs(perfNow())
}

/** Count this realm's clock from the runtime's boot epoch. A new epoch is a new boot. */
export function installBootEpoch(epoch: bigint): void {
  if (typeof epoch !== "bigint" || epoch <= 0n) {
    throw new RangeError("boot epoch must be a positive nanosecond count")
  }
  if (epoch === epochNs) return
  epochNs = epoch
  compared = false
  errorNs = undefined
  const sinceOrigin = sinceOriginNs(perfNow())
  const offset = originNs - epoch
  // Boot is in the past even when the wall clock was set back since: count on from zero.
  setOffset(offset + sinceOrigin < 0n ? -sinceOrigin : offset)
}

/**
 * Bring this Worker's clock onto the filesystem kernel's, once per boot and before it hands out a
 * reading. `ask` returns the kernel's `sinceBootNs()` and should be a quick round trip.
 */
export function alignBootClock(ask: () => bigint): void {
  if (compared) return
  const offset = new ClockOffset(LAUNCH_BUDGET_NS)
  while (offset.open) {
    const before = reading()
    const reference = ask()
    offset.add(before, reference, reading())
  }
  compared = true
  errorNs = offset.error
  const { correction } = offset
  if (correction !== 0n) setOffset(offsetNs + correction)
}

/**
 * `alignBootClock` for the process owner, which must not block and serves its processes meanwhile.
 * Each answer moves the clock as far as is known by then, and `moved` hears by how much. A kernel
 * lost on the way leaves the clock where its last answer put it.
 */
export async function alignBootClockAsync(
  ask: () => Promise<bigint>,
  moved: (byNs: bigint) => void,
): Promise<void> {
  if (compared) return
  const offset = new ClockOffset(OWNER_BUDGET_NS)
  const uncorrected = offsetNs
  const read = () => uncorrected + sinceOriginNs(perfNow())
  while (offset.open) {
    const before = read()
    const reference = await ask()
    offset.add(before, reference, read())
    const byNs = uncorrected + offset.correction - offsetNs
    if (byNs === 0n) continue
    setOffset(offsetNs + byNs)
    moved(byNs)
  }
  compared = true
  errorNs = offset.error
}

/** How far off the kernel's clock this realm can be, or undefined until it has compared them. */
export function bootClockError(): bigint | undefined {
  return errorNs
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
  const now = reading()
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
