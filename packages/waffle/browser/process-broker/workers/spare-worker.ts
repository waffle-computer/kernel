import { lifetimeLocks } from "../../../core/lifetime.js"
import {
  bunWorkers,
  WorkerLifetimeType,
  type WorkerLifetimeReply,
} from "../../../core/worker-exit-lock.js"
import type {
  MAIN_PRELOAD,
  THREAD_PRELOAD,
  MainPreload,
  ThreadPreload,
} from "../../worker/preload.js"
import { createModuleWorker, type WorkerSource } from "../../worker/source.js"
import {
  installInterimWorkerHandlers,
  WorkerExitObserver,
  type PreparedWorker,
} from "../worker-image.js"

export const QUOTA_EXCEEDED_ERROR = "QuotaExceededError"

/** True when a host refused Worker construction due to the native Worker slot quota. */
export function isWorkerQuotaError(error: unknown): error is DOMException {
  return error instanceof DOMException && error.name === QUOTA_EXCEEDED_ERROR
}

/** Clock used for spare Worker idle expiration; tests inject a manual clock. */
export interface SpareClock {
  now(): number
  /** Run `fire` once after `ms`; the returned function cancels it. */
  after(ms: number, fire: () => void): () => void
}

/** Default idle expiry clock: never keeps a Bun or Node process alive on its own. */
const SPARE_IDLE_CLOCK: SpareClock = {
  now: () => performance.now(),
  after(ms, fire) {
    const timer = setTimeout(fire, ms)
    ;(timer as { unref?: () => void }).unref?.()
    return () => clearTimeout(timer)
  },
}

interface SpareWorker extends PreparedWorker {
  readonly source: WorkerSource
}

interface StoppingSpare {
  readonly worker: Worker
  readonly exit: WorkerExitObserver
  stop: Promise<void>
  terminated: boolean
  inFlight: boolean
  failed: boolean
  error?: unknown
}

export interface SpareWorkerSlotOptions {
  readonly label: string
  readonly preloadType: typeof MAIN_PRELOAD | typeof THREAD_PRELOAD
  readonly report: (error: unknown) => void
  readonly allowBunClose: boolean
  readonly idleMs?: number
  readonly clock?: SpareClock
  readonly locks?: () => LockManager | undefined
}

function defaultSpareLocks(): LockManager | undefined {
  return bunWorkers ? undefined : lifetimeLocks()
}

/** Wraps an unclaimed freshly constructed Worker for tracked stop settlement. */
export function unarmedPreparedWorker(worker: Worker): PreparedWorker {
  return { worker, exit: new WorkerExitObserver() }
}

/**
 * Owns one unassigned speculative Worker and every in-flight or failed unassigned stop.
 * Shared by both `ReadyWorkerPool` (built-in clean main spare) and `ThreadWorkerPool`
 * (secondary thread spare) without pulling thread-launch code into the first-spawn graph.
 */
export class SpareWorkerSlot {
  readonly #label: string
  readonly #preloadType: typeof MAIN_PRELOAD | typeof THREAD_PRELOAD
  readonly #report: (error: unknown) => void
  readonly #allowBunClose: boolean
  readonly #idleMs: number | undefined
  readonly #clock: SpareClock
  readonly #locks: () => LockManager | undefined
  #spare?: SpareWorker
  #cancelExpiry?: () => void
  readonly #stopping = new Set<StoppingSpare>()
  #disposed = false
  #disabled = false

  constructor(options: SpareWorkerSlotOptions) {
    this.#label = options.label
    this.#preloadType = options.preloadType
    this.#report = options.report
    this.#allowBunClose = options.allowBunClose
    this.#idleMs = options.idleMs
    this.#clock = options.clock ?? SPARE_IDLE_CLOCK
    this.#locks = options.locks ?? defaultSpareLocks
  }

  get hasSpare(): boolean {
    return this.#spare !== undefined
  }

  /** True once `disable()` permanently turned off speculative fills for this slot. */
  get isDisabled(): boolean {
    return this.#disabled
  }

  /** True while any unassigned stop has not yet reached physical exit proof (including failed stops). */
  get hasUnstopped(): boolean {
    return this.#stopping.size > 0
  }

  /** True while at least one unassigned stop is actively awaiting termination or exit proof. */
  get hasPendingStop(): boolean {
    for (const entry of this.#stopping) {
      if (entry.inFlight) return true
    }
    return false
  }

  /** True while a failed stop has not yet terminated and can be retried to release its slot. */
  get hasRetryableStop(): boolean {
    for (const entry of this.#stopping) {
      if (entry.failed && !entry.terminated && !entry.inFlight) return true
    }
    return false
  }

  /** True when a standing spare, active stop, or retryable failed stop may still hold a slot. */
  get hasReclaimable(): boolean {
    return this.#spare !== undefined || this.hasPendingStop || this.hasRetryableStop
  }

  isSpare(worker: object): boolean {
    return this.#spare?.worker === worker
  }

  /**
   * Synchronously transfers the standing spare with continuous interim error/report handling.
   * Never hands out a dead or settled candidate.
   */
  take(source: WorkerSource): PreparedWorker | undefined {
    const spare = this.#spare
    if (!spare || spare.source !== source) return undefined
    if (spare.exit.settled) {
      this.discard()
      return undefined
    }
    this.#clearTimer()
    this.#spare = undefined
    const interim = installInterimWorkerHandlers(spare.worker, spare.exit)
    return { worker: spare.worker, exit: spare.exit, interim }
  }

  /**
   * Speculatively creates one clean Worker when eligible and no prior stop remains unproved.
   * Never triggers retries or evictions.
   */
  fill(source: WorkerSource): void {
    this.retryFailed()
    if (this.#spare || this.#disposed || this.#disabled || this.hasUnstopped) return
    const locks = this.#locks()
    if (!this.#allowBunClose && !locks) return
    if (!bunWorkers && !locks) return
    try {
      const worker = createModuleWorker(source)
      const exit = new WorkerExitObserver()
      const spare: SpareWorker = { source, worker, exit }
      this.#spare = spare
      if (this.#allowBunClose && !locks) exit.watchClose(worker)
      this.#watchSpareExit(spare)
      worker.onerror = (event) => {
        event.preventDefault()
        if (this.#spare === spare) this.discard()
      }
      worker.onmessage = ({ data }: MessageEvent<WorkerLifetimeReply>) => {
        if (this.#spare !== spare) return
        if (data?.type === WorkerLifetimeType.REPORT && data.client) {
          exit.identify(data)
          return
        }
        this.discard()
      }
      this.#scheduleExpiry(spare)
      const message: MainPreload | ThreadPreload = {
        type: this.#preloadType,
        ...(locks ? { lifetime: exit.armLifetime(locks) } : {}),
      }
      worker.postMessage(message)
    } catch {
      this.discard()
    }
  }

  /** Stops the standing spare if present; returns whether a standing spare was discarded. */
  discard(): boolean {
    return this.#discardEntry() !== undefined
  }

  /** Takes ownership of stopping an abandoned unassigned Worker and joins it at disposal. */
  stopUnassigned(prepared: PreparedWorker): void {
    this.#startUnassignedStop(prepared)
  }

  /** Permanently disables future fills for this slot and discards any standing spare. */
  disable(): void {
    this.#disabled = true
    this.discard()
  }

  dispose(): void {
    this.#disposed = true
    this.discard()
  }

  /**
   * Discards any standing spare and returns a promise settling once active or retryable stops
   * finish (propagating any remaining stop failure), or `undefined` when nothing is reclaimable.
   */
  evictAndSettle(): Promise<void> | undefined {
    const discarded = this.#discardEntry()
    if (!discarded && !this.hasPendingStop && !this.hasRetryableStop) return undefined
    return this.settleStopping(discarded ? [discarded] : undefined)
  }

  /**
   * Retries failed un-terminated stops once, awaits every stop currently in flight (including a
   * shared retry started by a concurrent waiter), and propagates any remaining stop failure before
   * callers proceed with demand or hand-out.
   */
  async settleStopping(alreadyAttempted?: Iterable<StoppingSpare>): Promise<void> {
    const retried = new Set(alreadyAttempted)
    const awaited = new Map<StoppingSpare, Promise<void>>()
    for (;;) {
      this.retryFailed(retried)
      const pending = this.#collectInFlightStops(awaited, retried)
      if (!pending.length) break
      await Promise.all(pending)
    }
    this.#throwFailed()
  }

  /** Retries failed un-terminated stops once and awaits in-flight stops without rejecting. */
  async settleQuietly(): Promise<void> {
    this.retryFailed()
    await Promise.all(Array.from(this.#stopping, (entry) => entry.stop))
  }

  #collectInFlightStops(
    awaited: Map<StoppingSpare, Promise<void>>,
    retried: Set<StoppingSpare>,
  ): Promise<void>[] {
    const pending: Promise<void>[] = []
    for (const entry of Array.from(this.#stopping)) {
      if (!entry.inFlight) continue
      const previous = awaited.get(entry)
      if (previous !== undefined && previous !== entry.stop) retried.add(entry)
      awaited.set(entry, entry.stop)
      pending.push(entry.stop)
    }
    return pending
  }

  /** Disposal settlement: retries failed stops and throws any remaining stop failures. */
  settled(): Promise<void> {
    return this.settleStopping()
  }

  #discardEntry(): StoppingSpare | undefined {
    this.#clearTimer()
    const spare = this.#spare
    if (!spare) return undefined
    this.#spare = undefined
    return this.#startUnassignedStop(spare)
  }

  #startUnassignedStop(prepared: PreparedWorker): StoppingSpare {
    const entry: StoppingSpare = {
      worker: prepared.worker,
      exit: prepared.exit,
      stop: Promise.resolve(),
      terminated: false,
      inFlight: false,
      failed: false,
    }
    this.#stopping.add(entry)
    this.#beginStop(entry)
    return entry
  }

  #throwFailed(): void {
    const errors = Array.from(this.#stopping)
      .filter((entry) => entry.failed)
      .map((entry) => entry.error)
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, `${this.#label} stops failed`)
  }

  retryFailed(retried?: Set<StoppingSpare>): boolean {
    let started = false
    for (const entry of Array.from(this.#stopping)) {
      if (!entry.failed || entry.terminated || entry.inFlight || retried?.has(entry)) continue
      retried?.add(entry)
      this.#beginStop(entry)
      started = true
    }
    return started
  }

  #watchSpareExit(spare: SpareWorker): void {
    const slotRef = new WeakRef(this)
    const spareRef = new WeakRef(spare)
    spare.exit.whenExited(() => {
      const slot = slotRef.deref()
      const current = spareRef.deref()
      if (slot && current && slot.#spare === current) slot.discard()
    })
  }

  #scheduleExpiry(spare: SpareWorker): void {
    if (this.#idleMs === undefined) return
    this.#clearTimer()
    this.#cancelExpiry = this.#clock.after(this.#idleMs, () => {
      this.#cancelExpiry = undefined
      if (this.#spare === spare) this.discard()
    })
  }

  #clearTimer(): void {
    this.#cancelExpiry?.()
    this.#cancelExpiry = undefined
  }

  #beginStop(entry: StoppingSpare): void {
    entry.failed = false
    entry.error = undefined
    entry.inFlight = true
    entry.stop = stopSpare(entry.worker, entry.exit, this.#label, () => {
      entry.terminated = true
    }).then(
      () => {
        entry.inFlight = false
        this.#stopping.delete(entry)
      },
      (error: unknown) => {
        entry.inFlight = false
        entry.failed = true
        entry.error = error
        this.#report(error)
      },
    )
  }
}

async function stopSpare(
  worker: Worker,
  exit: WorkerExitObserver,
  label: string,
  onTerminated: () => void,
): Promise<void> {
  worker.onmessage = null
  worker.onerror = null
  const stopped: unknown = worker.terminate()
  if (stopped !== undefined) await stopped
  onTerminated()
  if (!exit.armed && !exit.watching) {
    exit.expectExit(false, false)
    return
  }
  const proof = Promise.withResolvers<boolean>()
  exit.whenExited(proof.resolve)
  exit.expectIdleExit(stopped)
  if (!(await proof.promise)) throw new Error(`${label} exit is unproven`)
}
