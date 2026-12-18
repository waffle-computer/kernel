import {
  SharedMemoryAdmissionError,
  SharedMemoryRefusalKind,
} from "../../../memory/shared-memory-refusal.ts"
import { outOfMemory } from "../../../proc/start-failure.ts"
import type { ReadyWorkerPool } from "../worker-pool.js"

/** The ledger or the platform had no room for an image's memory; a stop can make room. */
export function noRoom(error: unknown): boolean {
  if (outOfMemory(error)) return true
  if (!(error instanceof SharedMemoryAdmissionError)) return false
  return error.refusal.kind !== SharedMemoryRefusalKind.CONFIGURATION
}

/**
 * Stop the idle thread Workers, whose memory a refused main image may need. Settles once they are
 * gone, when the image is worth another try; undefined when stopping them can't help.
 */
export function idleRoom(error: unknown, workers: ReadyWorkerPool): Promise<void> | undefined {
  return noRoom(error) ? workers.threads?.evictAll() : undefined
}
