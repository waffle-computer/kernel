import { alignBootClock, installBootEpoch, sinceBootNs } from "../../core/control/boot-clock.js"

/**
 * Put back the epoch a test replaced. An installed epoch leaves the clock waiting to be compared
 * with a kernel's, which a later test in the same realm may not serve, so compare it with itself.
 */
export function restoreBootEpoch(epochNs: bigint): void {
  installBootEpoch(epochNs)
  alignBootClock(sinceBootNs)
}
