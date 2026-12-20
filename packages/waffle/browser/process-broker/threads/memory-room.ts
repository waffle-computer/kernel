import {
  SharedMemoryAdmissionError,
  SharedMemoryRefusalKind,
} from "../../../memory/shared-memory-refusal.ts"
import { outOfMemory } from "../../../proc/start-failure.ts"
import { isWorkerQuotaError } from "../workers/spare-worker.js"
import type { ReadyWorkerPool } from "../worker-pool.js"

/** The ledger or the platform had no room for an image's memory; a stop can make room. */
export function noRoom(error: unknown): boolean {
  if (outOfMemory(error)) return true
  if (!(error instanceof SharedMemoryAdmissionError)) return false
  return error.refusal.kind !== SharedMemoryRefusalKind.CONFIGURATION
}

/**
 * Stop speculative spares or idle thread Workers that a refused launch may need. Settles once
 * they are gone, when the image is worth another try; undefined when stopping them can't help.
 */
export function idleRoom(error: unknown, workers: ReadyWorkerPool): Promise<void> | undefined {
  if (isWorkerQuotaError(error)) return workers.reclaimWorkerSlot()
  return noRoom(error) ? workers.threads?.evictAll() : undefined
}
