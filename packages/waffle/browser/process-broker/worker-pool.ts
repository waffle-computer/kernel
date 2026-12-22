import { IDLE_THREAD_WORKER_MS } from "../../core/control/thread-limits.js"
import { MAIN_PRELOAD } from "../worker/preload.js"
import { createModuleWorker, isBuiltinPreview1Source, type WorkerSource } from "../worker/source.js"
import {
  isWorkerQuotaError,
  SpareWorkerSlot,
  unarmedPreparedWorker,
  type SpareClock,
} from "./workers/spare-worker.js"
import type { ThreadWorkerPool } from "./threads/worker-pool.js"
import { isPreparedWorker, type PreparedWorker } from "./worker-image.js"

const MAX_WORKER_RECLAIM_ROUNDS = 3

export interface ReadyWorkerPoolOptions {
  readonly report?: (error: unknown) => void
  readonly canSpeculateMain?: () => boolean
  readonly mainSpareClock?: SpareClock
  readonly mainSpareLocks?: () => LockManager | undefined
}

export interface AcquireWorkerOptions<T> {
  readonly tryMainSpare: boolean
  readonly isAlive: () => boolean
  readonly claim: (acquired: PreparedWorker | Worker) => T
}

function asPrepared(acquired: PreparedWorker | Worker): PreparedWorker {
  return isPreparedWorker(acquired) ? acquired : unarmedPreparedWorker(acquired)
}

/**
 * Owns the runtime's single expiring clean built-in main Worker spare and coordinates
 * native Worker slot eviction across main and secondary thread pools. External `take()`
 * remains inert and single-use.
 */
export class ReadyWorkerPool {
  private disposed = false
  private readonly canSpeculateMain: () => boolean
  private readonly mainSpare: SpareWorkerSlot
  /** Refused launches that wait for a slot. A new spare could take it before they try again. */
  private waitingLaunches = 0
  /** The main spare to start once no launch waits. */
  private heldFill?: WorkerSource

  /** Installed by the first secondary launch; never loaded on first spawn. */
  threads?: ThreadWorkerPool

  constructor(options: ReadyWorkerPoolOptions = {}) {
    this.canSpeculateMain = options.canSpeculateMain ?? (() => true)
    this.mainSpare = new SpareWorkerSlot({
      label: "unused main Worker",
      preloadType: MAIN_PRELOAD,
      report: options.report ?? (() => {}),
      allowBunClose: false,
      idleMs: IDLE_THREAD_WORKER_MS,
      clock: options.mainSpareClock,
      locks: options.mainSpareLocks,
    })
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  get speculatesMain(): boolean {
    return !this.disposed && !this.mainSpare.isDisabled && this.canSpeculateMain()
  }

  /** Secondary-thread-only public idle semantics. */
  isIdle(worker: object): boolean {
    return this.threads?.isIdle(worker) ?? false
  }

  hasMainSpare(): boolean {
    return this.mainSpare.hasSpare
  }

  hasPendingMainSpareStop(): boolean {
    return this.mainSpare.hasPendingStop
  }

  hasUnstoppedMainSpare(): boolean {
    return this.mainSpare.hasUnstopped
  }

  hasReclaimableMainSpare(): boolean {
    return this.mainSpare.hasReclaimable
  }

  /** Takes the standing clean built-in main spare when eligible; never constructs one. */
  takePrepared(source: WorkerSource): PreparedWorker | undefined {
    if (this.disposed) throw new Error("Worker pool is disposed")
    if (!isBuiltinPreview1Source(source) || !this.canSpeculateMain()) return undefined
    return this.mainSpare.take(source)
  }

  /** Refills one expiring clean built-in main spare after a successful main bootstrap post. */
  fillMain(source: WorkerSource): void {
    if (this.disposed || !isBuiltinPreview1Source(source) || !this.canSpeculateMain()) return
    if (this.waitingLaunches) {
      this.heldFill = source
      return
    }
    this.mainSpare.fill(source)
  }

  /** True while a refused launch waits, when no spare may start. */
  get holdsFills(): boolean {
    return this.waitingLaunches > 0
  }

  /** Starts no spare until the result is called. Each waiting launch holds its own. */
  holdFills(): () => void {
    this.waitingLaunches++
    let held = true
    return () => {
      if (!held) return
      held = false
      this.waitingLaunches--
      if (this.waitingLaunches || !this.heldFill) return
      const source = this.heldFill
      this.heldFill = undefined
      this.fillMain(source)
    }
  }

  /** Permanently disables clean main-spare speculation and discards any standing spare. */
  disableMainSpare(): void {
    this.mainSpare.disable()
  }

  /** Joins any in-flight or retryable main-spare stop until physical exit proof settles. */
  settleMainSpare(): Promise<void> {
    return this.mainSpare.settleStopping()
  }

  /** Discards a standing main spare (if any) and returns its stop settlement, or undefined. */
  evictAndSettleMainSpareRoom(): Promise<void> | undefined {
    return this.mainSpare.evictAndSettle()
  }

  /** Reclaims a standing or stopping main spare for external callers (OPFS, restores). */
  async evictAndSettleMainSpare(): Promise<boolean> {
    const room = this.mainSpare.evictAndSettle()
    if (!room) return false
    await room
    return true
  }

  /** Stops an abandoned unassigned Worker (e.g., pre-post preload failure or cancelled claim). */
  stopUnassigned(acquired: PreparedWorker | Worker): void {
    this.mainSpare.stopUnassigned(asPrepared(acquired))
  }

  /**
   * Reclaims one speculative/idle native Worker slot in strict priority order:
   * clean main spare first, then thread spare, then idle thread Workers.
   */
  reclaimWorkerSlot(): Promise<void> | undefined {
    const mainRoom = this.mainSpare.evictAndSettle()
    if (mainRoom) return mainRoom
    const threadSpareRoom = this.threads?.evictAndSettleSpare()
    if (threadSpareRoom) return threadSpareRoom
    return this.threads?.evictAll()
  }

  /**
   * Stops the next idle Worker in the order of `reclaimWorkerSlot`, and does not wait for it. A
   * spare that could not be stopped before is tried again, because it still has its slot.
   */
  stopOneIdle(): void {
    this.mainSpare.retryFailed()
    this.threads?.retrySpareStop()
    if (this.mainSpare.discard() || this.threads?.discard()) return
    this.threads?.evict()
  }

  /**
   * Inert single-use Worker creation for external roots and synchronous callers.
   * Never hands out a pre-armed spare. On quota exhaustion, evicts spares in priority order
   * without bypassing an already-stopping higher-priority spare.
   */
  take(source: WorkerSource): Worker {
    if (this.disposed) throw new Error("Worker pool is disposed")
    try {
      return createModuleWorker(source)
    } catch (error) {
      if (!isWorkerQuotaError(error)) throw error
      if (this.mainSpare.hasPendingStop || this.mainSpare.hasRetryableStop) throw error
      if (this.mainSpare.discard()) return createModuleWorker(source)
      if (this.threads?.hasStoppingSpare()) throw error
      if (!this.threads?.discard() && !this.threads?.evict()) throw error
      return createModuleWorker(source)
    }
  }

  /**
   * A Worker without waiting, or the browser's refusal for a caller that tries again later. A caller
   * that cannot use the Worker returns it to `stopUnassigned`.
   */
  takeNow(source: WorkerSource, tryMainSpare: boolean): PreparedWorker | Worker {
    if (this.disposed) throw new Error("Worker pool is disposed")
    const prepared = tryMainSpare ? this.takePrepared(source) : undefined
    return prepared ?? createModuleWorker(source)
  }

  /**
   * Acquires a Worker synchronously when possible, or awaits native slot release on
   * `QuotaExceededError`, synchronously revalidating `isAlive()` before each retry and
   * claiming synchronously in the same turn so no unclaimed Worker escapes across awaits.
   */
  acquireFor<T>(
    source: WorkerSource,
    options: AcquireWorkerOptions<T>,
  ): { readonly value: T } | undefined | Promise<{ readonly value: T } | undefined> {
    if (!options.isAlive() || this.disposed) return undefined
    if (options.tryMainSpare) {
      const prepared = this.takePrepared(source)
      if (prepared) return this.claimSynchronously(prepared, options)
    }
    try {
      const worker = createModuleWorker(source)
      return this.claimSynchronously(worker, options)
    } catch (error) {
      if (!isWorkerQuotaError(error)) throw error
      const room = this.reclaimWorkerSlot()
      if (!room) throw error
      return this.continueAcquire(source, room, options)
    }
  }

  dispose(): void {
    this.disposed = true
    this.mainSpare.dispose()
    this.threads?.dispose()
  }

  /** Disposal settlement joining main spare stops even when `threads` was never created. */
  async settled(): Promise<void> {
    const stops = this.threads
      ? [this.mainSpare.settled(), this.threads.settled()]
      : [this.mainSpare.settled()]
    const results = await Promise.allSettled(stops)
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    )
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, "unused Worker stops failed")
  }

  private async continueAcquire<T>(
    source: WorkerSource,
    firstRoom: Promise<void>,
    options: AcquireWorkerOptions<T>,
  ): Promise<{ readonly value: T } | undefined> {
    let room: Promise<void> | undefined = firstRoom
    for (let round = 0; round < MAX_WORKER_RECLAIM_ROUNDS; round++) {
      await room
      if (!options.isAlive() || this.disposed) return undefined
      try {
        const worker = createModuleWorker(source)
        return this.claimSynchronously(worker, options)
      } catch (error) {
        if (!isWorkerQuotaError(error)) throw error
        room = this.reclaimWorkerSlot()
        if (!room) throw error
      }
    }
    if (!options.isAlive() || this.disposed) return undefined
    const worker = createModuleWorker(source)
    return this.claimSynchronously(worker, options)
  }

  private claimSynchronously<T>(
    acquired: PreparedWorker | Worker,
    options: AcquireWorkerOptions<T>,
  ): { readonly value: T } | undefined {
    if (!options.isAlive() || this.disposed) {
      this.stopUnassigned(acquired)
      return undefined
    }
    return { value: options.claim(acquired) }
  }
}
