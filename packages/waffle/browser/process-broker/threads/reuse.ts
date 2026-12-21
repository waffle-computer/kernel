import { onlineCpuCount } from "../../../core/control/thread-limits.js"
import { runtimeBudgetBytes } from "../../../memory/runtime-budget.js"
import type { RuntimeReservations } from "../../../memory/reservations.js"
import { readOutcome } from "../../../proc/outcome.js"
import type { RuntimeChild, SharedGuestImages } from "../image-records.js"
import {
  BOUNDED_MAPPED_BYTES,
  requestMappedBytes,
  UNBOUNDED_MAPPED_BYTES,
} from "../workers/stop-drain.js"
import type { ThreadWorkerPool } from "./worker-pool.js"
import { ThreadWorkerState, type ThreadWorkerRecord } from "./worker-record.js"

// A thread that ended may leave its Worker to the next thread of the same process image, which
// then starts without loading a Worker. The Worker keeps its loaded code. Everything of the thread
// is new: the instance, its lanes and its ports.

/** How many idle Workers a process image keeps, and how much memory each may hold. */
interface ReuseLimits {
  readonly idleWorkers: number
  readonly mappedBytes: number
}

/**
 * A page with a memory budget, such as an iPhone's. The one idle Worker costs about what the spare
 * one does.
 */
const BOUNDED_LIMITS: ReuseLimits = { idleWorkers: 1, mappedBytes: BOUNDED_MAPPED_BYTES }

function reuseLimits(reservations: RuntimeReservations): ReuseLimits {
  if (runtimeBudgetBytes(reservations) !== null) return BOUNDED_LIMITS
  // Programs size their thread pools from the CPU count the kernel reports.
  return { idleWorkers: onlineCpuCount(), mappedBytes: UNBOUNDED_MAPPED_BYTES }
}

/** What a thread's start request maps into its Worker for that thread alone. */
export const threadBytes = requestMappedBytes

/**
 * What the next thread of `shared` is expected to map. Threads that run the same code differ: one
 * that gets used pipe buffers back makes few of its own. So this is the largest so far, but no
 * single thread may end all reuse.
 */
function expectedBytes({ largestThread }: SharedGuestImages, { mappedBytes }: ReuseLimits): number {
  return Math.min(largestThread, mappedBytes / 2)
}

/**
 * Count the thread `worker` just ran toward the largest one. Idle Workers were kept for a smaller
 * one, so those the next thread may no longer fit on stop.
 */
function measureThread(
  shared: SharedGuestImages,
  worker: ThreadWorkerRecord,
  pool: ThreadWorkerPool,
  limits: ReuseLimits,
): void {
  const before = expectedBytes(shared, limits)
  shared.largestThread = Math.max(shared.largestThread, worker.mappedBytes - worker.earlierBytes)
  const expected = expectedBytes(shared, limits)
  if (expected > before) pool.stopLarger(shared, limits.mappedBytes - expected)
}

/**
 * Keep the Worker of an ended thread for the process image's next thread. Nothing runs between the
 * checks and the keeping, so an image that stops finds the Worker either way.
 */
export function keepWorker(
  main: RuntimeChild,
  worker: ThreadWorkerRecord,
  pool: ThreadWorkerPool,
  reservations: RuntimeReservations,
  stop: () => void,
): boolean {
  const shared = main.sharedGuest
  if (!shared || worker.state !== ThreadWorkerState.ENDING || worker.failed) return false
  const limits = reuseLimits(reservations)
  measureThread(shared, worker, pool, limits)
  if (shared.sealed || main.stopping || readOutcome(main.context.outcome)) return false
  if (pool.disposed || !worker.image.exitProvable) return false
  if (pool.idleOf(shared) >= limits.idleWorkers) return false
  if (worker.mappedBytes + expectedBytes(shared, limits) > limits.mappedBytes) return false
  worker.state = ThreadWorkerState.IDLE
  pool.keep(shared, worker, stop)
  return true
}

/** Take an idle Worker of `shared` for its next thread. */
export function takeWorker(
  shared: SharedGuestImages,
  pool: ThreadWorkerPool,
): ThreadWorkerRecord | undefined {
  const worker = pool.takeIdle(shared)
  if (!worker) return undefined
  worker.launch++
  worker.earlierBytes = worker.mappedBytes
  worker.state = ThreadWorkerState.RUNNING
  worker.ended = Promise.withResolvers<boolean>()
  worker.ending = undefined
  return worker
}
