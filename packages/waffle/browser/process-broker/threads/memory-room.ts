import {
  SharedMemoryAdmissionError,
  SharedMemoryRefusalKind,
} from "../../../memory/shared-memory-refusal.ts"
import { outOfMemory } from "../../../proc/start-failure.ts"
import { launchRoom } from "../../../programs/preview1.js"
import { isWorkerQuotaError } from "../workers/spare-worker.js"
import type { ReadyWorkerPool } from "../worker-pool.js"

/** The ledger or the platform had no room for an image's memory; a stop can make room. */
export function noRoom(error: unknown): boolean {
  if (outOfMemory(error)) return true
  if (!(error instanceof SharedMemoryAdmissionError)) return false
  return error.refusal.kind !== SharedMemoryRefusalKind.CONFIGURATION
}

/**
 * What a refused launch waits for before another try: what the refusal itself names, or else the
 * end of the speculative spares or idle thread Workers it may need. Undefined when neither helps.
 */
export function idleRoom(error: unknown, workers: ReadyWorkerPool): Promise<void> | undefined {
  const named = launchRoom.get(error as object)
  if (named) return named.settled
  if (isWorkerQuotaError(error)) return workers.reclaimWorkerSlot()
  return noRoom(error) ? workers.threads?.evictAll() : undefined
}

/** Asks idle Workers that a failed wake may need to leave. Nothing waits for them. */
export function askIdleRoom(error: unknown, workers: ReadyWorkerPool): void {
  if (isWorkerQuotaError(error)) workers.stopOneIdle()
  else if (noRoom(error)) workers.threads?.stopIdle()
}
