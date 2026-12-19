import { onlineCpuCount } from "../../../core/control/thread-limits.js"
import { runtimeBudgetBytes } from "../../../memory/runtime-budget.js"
import type { RuntimeReservations } from "../../../memory/reservations.js"
import { sharedArrayBufferMaxByteLength } from "../../../proc/intrinsics/host.js"
import { readOutcome } from "../../../proc/outcome.js"
import type { RuntimeWorkerRequest } from "../../worker/contracts.js"
import type { RuntimeChild, SharedGuestImages } from "../image-records.js"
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
const BOUNDED_LIMITS: ReuseLimits = { idleWorkers: 1, mappedBytes: 2 * 1024 * 1024 }

/**
 * A realm holds the buffers of its ended threads until it collects them, and the page can't see
 * that. Past this many bytes the Worker's exit returns them.
 */
const UNBOUNDED_MAPPED_BYTES = 16 * 1024 * 1024

function reuseLimits(reservations: RuntimeReservations): ReuseLimits {
  if (runtimeBudgetBytes(reservations) !== null) return BOUNDED_LIMITS
  // Programs size their thread pools from the CPU count the kernel reports.
  return { idleWorkers: onlineCpuCount(), mappedBytes: UNBOUNDED_MAPPED_BYTES }
}

/** What a thread's start request maps into its Worker for that thread alone. */
export function threadBytes(request: RuntimeWorkerRequest): number {
  const { filesystem, processOwner, terminalOutput, socketLane, parkLane, copyControl } = request
  const buffers = [
    filesystem.sab,
    processOwner?.lane,
    processOwner?.body,
    terminalOutput?.buffer,
    socketLane?.lane,
    parkLane,
    copyControl,
  ]
  let total = 0
  for (const buffer of buffers) if (buffer) total += sharedArrayBufferMaxByteLength(buffer)
  return total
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
  shared.largestThread = Math.max(shared.largestThread, worker.mappedBytes - worker.earlierBytes)
  if (shared.sealed || main.stopping || readOutcome(main.context.outcome)) return false
  if (pool.disposed || !worker.image.exitProvable) return false
  const limits = reuseLimits(reservations)
  if (pool.idleOf(shared) >= limits.idleWorkers) return false
  // Threads that run the same code differ: one that gets used pipe buffers back makes few of its own.
  // Expect the largest so far, but let no single thread end all reuse.
  const expected = Math.min(shared.largestThread, limits.mappedBytes / 2)
  if (worker.mappedBytes + expected > limits.mappedBytes) return false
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
