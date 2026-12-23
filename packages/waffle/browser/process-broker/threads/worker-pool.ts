import { THREAD_PRELOAD } from "../../worker/preload.js"
import type { WorkerSource } from "../../worker/source.js"
import type { SharedGuestImages } from "../image-records.js"
import { SpareWorkerSlot } from "../workers/spare-worker.js"
import type { PreparedWorker } from "../worker-image.js"
import {
  IDLE_THREAD_WORKER_MS,
  MAX_RUNTIME_THREADS,
  THREAD_IMAGE_STOP_WAIT_MS,
} from "../../../core/control/thread-limits.js"
import { HOST_CLOCK, IDLE_CLOCK, type ThreadImageClock } from "./clock.js"
import type { ProcessThreadImages } from "./images.js"
import type { ThreadWorkerRecord } from "./worker-record.js"

type Release = () => Promise<void>

/** A Worker that ran a thread and waits for the next one of the same process image. */
interface IdleWorker {
  readonly owner: SharedGuestImages
  readonly worker: ThreadWorkerRecord
  readonly since: number
  /** Begin its one stop, which takes it out of the pool. */
  readonly stop: () => void
}

/**
 * The Workers no thread has. A runtime has one Preview 1 entry, and only secondary images use
 * these. The spare never ran anything, so any process may take it; its observer follows it into an
 * image or proves the spare's own stop. An idle Worker still reaches the memory of the process
 * image it ran for, so only that image may take it, and the image's stop stops it. One that no
 * thread took for `IDLE_THREAD_WORKER_MS` is stopped too.
 */
export class ThreadWorkerPool {
  readonly #spare: SpareWorkerSlot
  /** Longest idle first. */
  #idle: IdleWorker[] = []
  /** The exits of Workers no thread has any more, whose memory is on its way back. */
  readonly #leaving = new Set<Promise<void>>()
  /** Cancels the one timer, which waits for the longest idle Worker. Absent without one. */
  #cancelTimer?: () => void
  readonly #users = new Map<Release, () => boolean>()
  #disposed = false

  constructor(
    report: (error: unknown) => void,
    private readonly images: Pick<ProcessThreadImages, "running" | "workerLeaving">,
    private readonly clock: ThreadImageClock = IDLE_CLOCK,
    private readonly waitClock: ThreadImageClock = HOST_CLOCK,
  ) {
    this.#spare = new SpareWorkerSlot({
      label: "unused thread Worker",
      preloadType: THREAD_PRELOAD,
      report,
      allowBunClose: true,
      clock,
    })
  }

  get disposed(): boolean {
    return this.#disposed
  }

  isIdle(worker: object): boolean {
    if (this.#spare.isSpare(worker)) return true
    return this.#idle.some((entry) => entry.worker.image.runs(worker))
  }

  /** How many idle Workers process image `owner` has. */
  idleOf(owner: SharedGuestImages): number {
    return this.#idle.filter((entry) => entry.owner === owner).length
  }

  /** Keep `worker` for the next thread of `owner`. */
  keep(owner: SharedGuestImages, worker: ThreadWorkerRecord, stop: () => void): void {
    const entry: IdleWorker = { owner, worker, since: this.clock.now(), stop }
    this.#idle.push(entry)
    this.#watchOldest()
    // A Worker that dies idle must still leave its process. The proof must not keep it alive.
    const kept = new WeakRef(entry)
    void worker.image.exitProof().then(() => {
      const exited = kept.deref()
      if (exited && this.#idle.includes(exited)) exited.stop()
    })
  }

  /** The idle Worker `owner` used last. Its caller publishes a thread on it or stops it. */
  takeIdle(owner: SharedGuestImages): ThreadWorkerRecord | undefined {
    const index = this.#idle.findLastIndex((entry) => entry.owner === owner)
    return index < 0 ? undefined : this.#remove(index)
  }

  #remove(index: number): ThreadWorkerRecord {
    const [entry] = this.#idle.splice(index, 1)
    this.#watchOldest()
    return entry!.worker
  }

  /** Aim the timer at the longest idle Worker. A taken or stopping one is no longer in the list. */
  #watchOldest(): void {
    this.#cancelTimer?.()
    this.#cancelTimer = undefined
    const [oldest] = this.#idle
    if (!oldest || this.#disposed) return
    const left = oldest.since + IDLE_THREAD_WORKER_MS - this.clock.now()
    this.#cancelTimer = this.clock.after(Math.max(0, left), () => this.#stopExpired())
  }

  #stopExpired(): void {
    const expired = this.clock.now() - IDLE_THREAD_WORKER_MS
    for (const { stop } of this.#idle.filter(({ since }) => since <= expired)) stop()
    this.#watchOldest()
  }

  /**
   * The stop of an idle Worker, or of one whose launch was refused, began: a launch that needs its
   * place or its memory may wait for it.
   */
  leaving(worker: ThreadWorkerRecord): void {
    const index = this.#idle.findIndex((entry) => entry.worker === worker)
    if (index >= 0) this.#remove(index)
    const { promise } = worker.exited
    this.#leaving.add(promise)
    void promise.then(() => this.#leaving.delete(promise))
    this.images.workerLeaving(promise)
  }

  /** Stop the idle Workers of `owner` whose threads left more than `mappedBytes`. */
  stopLarger(owner: SharedGuestImages, mappedBytes: number): void {
    const larger = this.#idle.filter(
      (entry) => entry.owner === owner && entry.worker.mappedBytes > mappedBytes,
    )
    for (const { stop } of larger) stop()
  }

  /** Stop the longest idle Worker of any process. False without one. */
  evict(): boolean {
    const [oldest] = this.#idle
    oldest?.stop()
    return oldest !== undefined
  }

  /** Stop every idle Worker, and do not wait for them. */
  stopIdle(): void {
    for (const { stop } of this.#idle.slice()) stop()
  }

  /**
   * Stop every idle Worker. Settles once they and the ones already leaving are gone, or after
   * `THREAD_IMAGE_STOP_WAIT_MS`, since a stop can hang. Undefined without any.
   */
  evictAll(): Promise<void> | undefined {
    this.stopIdle()
    if (!this.#leaving.size) return undefined
    const { promise, resolve } = Promise.withResolvers<void>()
    const cancel = this.waitClock.after(THREAD_IMAGE_STOP_WAIT_MS, resolve)
    void Promise.all(this.#leaving).then(() => {
      cancel()
      resolve()
    })
    return promise
  }

  /** Each process epoch joins once, regardless of how many threads it creates. */
  join(hasRoom: () => boolean): Release {
    let stop: Promise<void> | undefined
    const release: Release = () => (stop ??= this.#leave(release))
    this.#users.set(release, hasRoom)
    return release
  }

  async #leave(release: Release): Promise<void> {
    this.#users.delete(release)
    if (this.#users.size) return
    this.#spare.discard()
    await this.#spare.settleQuietly()
  }

  take(source: WorkerSource): PreparedWorker | undefined {
    return this.#spare.take(source)
  }

  /**
   * The real launch of one of `owner`'s threads has already posted. Speculation cannot refuse that
   * launch. A process with an idle Worker of its own needs no spare.
   */
  fill(source: WorkerSource, owner: SharedGuestImages): void {
    this.#spare.retryFailed()
    if (this.idleOf(owner)) return
    if (this.#disposed || !this.#hasRoom()) return
    this.#spare.fill(source)
  }

  #hasRoom(): boolean {
    if (this.images.running >= MAX_RUNTIME_THREADS) return false
    for (const hasRoom of this.#users.values()) {
      try {
        if (hasRoom()) return true
      } catch {
        // The process directory may already be collected; treat it as no room.
      }
    }
    return false
  }

  discard(): boolean {
    return this.#spare.discard()
  }

  /** Tries again to stop a spare that could not be stopped. */
  retrySpareStop(): void {
    this.#spare.retryFailed()
  }

  hasStoppingSpare(): boolean {
    return this.#spare.hasPendingStop || this.#spare.hasRetryableStop
  }

  evictAndSettleSpare(): Promise<void> | undefined {
    return this.#spare.evictAndSettle()
  }

  stopUnassigned(prepared: PreparedWorker): void {
    this.#spare.stopUnassigned(prepared)
  }

  dispose(): void {
    this.#disposed = true
    this.#watchOldest()
    this.#spare.dispose()
  }

  settled(): Promise<void> {
    return this.#spare.settled()
  }
}
