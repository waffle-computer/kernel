import { runtimeBudgetBytes } from "../../../memory/runtime-budget.js"
import type { RuntimeReservations } from "../../../memory/reservations.js"
import { sharedArrayBufferMaxByteLength } from "../../../proc/intrinsics/host.js"
import type { RuntimeWorkerRequest } from "../../worker/contracts.js"
import type { StopDrain } from "../worker-image.js"

/**
 * Cumulative tracked SAB mapping cap on one reused Worker under a bounded memory platform
 * (matching `BOUNDED_LIMITS.mappedBytes` in `threads/reuse.ts`).
 */
export const BOUNDED_MAPPED_BYTES = 2 * 1024 * 1024

/**
 * Cumulative tracked SAB mapping cap on one reused Worker under an unbounded platform
 * (matching `UNBOUNDED_MAPPED_BYTES` in `threads/reuse.ts`).
 */
export const UNBOUNDED_MAPPED_BYTES = 16 * 1024 * 1024

/** Returns the cumulative tracked `mappedBytes` reuse ceiling for `reservations`. */
export function mappedBytesLimit(reservations: RuntimeReservations): number {
  return runtimeBudgetBytes(reservations) !== null ? BOUNDED_MAPPED_BYTES : UNBOUNDED_MAPPED_BYTES
}

/** What one generation's start request maps into its Worker at launch. */
export function requestMappedBytes(request: RuntimeWorkerRequest): number {
  const {
    filesystem,
    processOwner,
    terminalOutput,
    socketLane,
    parkLane,
    copyControl,
    execCompletion,
    continuation,
  } = request
  const buffers = [
    filesystem.sab,
    processOwner?.lane,
    processOwner?.body,
    terminalOutput?.buffer,
    socketLane?.lane,
    parkLane,
    copyControl,
    execCompletion,
    continuation?.companionTransfer,
    request.sleepControl,
  ]
  let total = 0
  for (const buffer of buffers) {
    if (buffer) total += sharedArrayBufferMaxByteLength(buffer)
  }
  return total
}

/**
 * Combines prior ended generations' late attachment-port drains with an optional current drain.
 * Shared by both secondary thread stops and reused main Worker stops without pulling `threads/`
 * into the first-spawn bundle graph.
 */
export function combineDrains(drains: readonly StopDrain[], extra?: StopDrain): StopDrain {
  const all = extra ? drains.concat(extra) : drains.slice()
  return {
    pending: () => all.some(({ pending }) => pending()),
    drain: () => {
      const waits = all.flatMap(({ drain }) => drain() ?? [])
      return waits.length ? Promise.all(waits).then(() => {}) : undefined
    },
    terminated: () => {
      for (const { terminated } of all) terminated()
    },
  }
}
