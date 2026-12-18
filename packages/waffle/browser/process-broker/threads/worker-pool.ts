import { lifetimeLocks } from "../../../core/lifetime.js"
import {
  bunWorkers,
  WorkerLifetimeType,
  type WorkerLifetimeReply,
} from "../../../core/worker-exit-lock.js"
import { THREAD_PRELOAD, type ThreadPreload } from "../../worker/preload.js"
import { createModuleWorker, type WorkerSource } from "../../worker/source.js"
import type { SharedGuestImages } from "../image-records.js"
import { WorkerExitObserver, type PreparedWorker } from "../worker-image.js"
import { MAX_RUNTIME_THREADS } from "../../../core/control/thread-limits.js"
import type { ProcessThreadImages } from "./images.js"
import { ThreadEndWaits } from "./thread-end.js"
import type { ThreadWorkerRecord } from "./worker-record.js"

type Release = () => Promise<void>

interface Spare extends PreparedWorker {
  readonly source: WorkerSource
}

/** A Worker that ran a thread and waits for the next one of the same process image. */
interface IdleWorker {
  readonly owner: SharedGuestImages
  readonly worker: ThreadWorkerRecord
  /** Begin its one stop, which takes it out of the pool. */
  readonly stop: () => void
}

interface StoppingSpare {
  readonly spare: Spare
  stop: Promise<void>
  terminated: boolean
  failed: boolean
  error?: unknown
}

/**
 * The Workers no thread has. A runtime has one Preview 1 entry, and only secondary images use
 * these. The spare never ran anything, so any process may take it; its observer follows it into an
 * image or proves the spare's own stop. An idle Worker still reaches the memory of the process
 * image it ran for, so only that image may take it, and the image's stop stops it.
 */
export class ThreadWorkerPool {
  #spare?: Spare
  /** Longest idle first. */
  #idle: IdleWorker[] = []
  readonly #users = new Map<Release, () => boolean>()
  #disposed = false
  readonly #stopping = new Set<StoppingSpare>()

  constructor(
    private readonly report: (error: unknown) => void,
    private readonly images: Pick<ProcessThreadImages, "running" | "idleStopping">,
    readonly ends = new ThreadEndWaits(),
  ) {}

  get disposed(): boolean {
    return this.#disposed
  }

  isIdle(worker: object): boolean {
    if (this.#spare?.worker === worker) return true
    return this.#idle.some((entry) => entry.worker.image.runs(worker))
  }

  /** How many idle Workers process image `owner` has. */
  idleOf(owner: SharedGuestImages): number {
    return this.#idle.filter((entry) => entry.owner === owner).length
  }

  /** Keep `worker` for the next thread of `owner`. */
  keep(owner: SharedGuestImages, worker: ThreadWorkerRecord, stop: () => void): void {
    const entry: IdleWorker = { owner, worker, stop }
    this.#idle.push(entry)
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
    return index < 0 ? undefined : this.#idle.splice(index, 1)[0]!.worker
  }

  /** `worker`'s stop began: a launch that needs its place may wait for it. */
  idleStopping(worker: ThreadWorkerRecord): void {
    const index = this.#idle.findIndex((entry) => entry.worker === worker)
    if (index < 0) return
    this.#idle.splice(index, 1)
    this.images.idleStopping(worker.exited.promise)
  }

  /** Stop the longest idle Worker of any process. False without one. */
  evict(): boolean {
    const [oldest] = this.#idle
    oldest?.stop()
    return oldest !== undefined
  }

  /** Stop every idle Worker. Settles once they are gone, or undefined without one. */
  evictAll(): Promise<void> | undefined {
    if (!this.#idle.length) return undefined
    const evicted = this.#idle.slice()
    for (const { stop } of evicted) stop()
    return Promise.all(evicted.map(({ worker }) => worker.exited.promise)).then(() => {})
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
    this.discard()
    this.#retryFailed()
    await Promise.all(Array.from(this.#stopping, (entry) => entry.stop))
  }

  take(source: WorkerSource): Spare | undefined {
    const spare = this.#spare
    if (!spare || spare.source !== source) return undefined
    this.#spare = undefined
    spare.worker.onerror = null
    spare.worker.onmessage = null
    return spare
  }

  /**
   * The real launch of one of `owner`'s threads has already posted. Speculation cannot refuse that
   * launch. A process with an idle Worker of its own needs no spare.
   */
  fill(source: WorkerSource, owner: SharedGuestImages): void {
    this.#retryFailed()
    if (this.idleOf(owner)) return
    if (this.#spare || this.#disposed || this.#hasUnstopped() || !this.#hasRoom()) return
    const locks = bunWorkers ? undefined : lifetimeLocks()
    if (!bunWorkers && !locks) return
    try {
      const worker = createModuleWorker(source)
      const exit = new WorkerExitObserver()
      this.#spare = { source, worker, exit }
      exit.watchClose(worker)
      worker.onerror = (event) => {
        event.preventDefault()
        if (this.isIdle(worker)) this.discard()
      }
      worker.onmessage = ({ data }: MessageEvent<WorkerLifetimeReply>) => {
        if (!this.isIdle(worker)) return
        if (data?.type === WorkerLifetimeType.REPORT && data.client) exit.identify(data)
        else this.discard()
      }
      const message: ThreadPreload = {
        type: THREAD_PRELOAD,
        ...(locks ? { lifetime: exit.armLifetime(locks) } : {}),
      }
      worker.postMessage(message)
    } catch {
      this.discard()
    }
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
    const spare = this.#spare
    if (!spare) return false
    this.#spare = undefined
    const entry: StoppingSpare = {
      spare,
      stop: Promise.resolve(),
      terminated: false,
      failed: false,
    }
    this.#stopping.add(entry)
    this.#beginStop(entry)
    return true
  }

  #beginStop(entry: StoppingSpare): void {
    entry.failed = false
    entry.error = undefined
    entry.stop = stopSpare(entry.spare, () => {
      entry.terminated = true
    }).then(
      () => {
        this.#stopping.delete(entry)
      },
      (error: unknown) => {
        entry.failed = true
        entry.error = error
        this.report(error)
      },
    )
  }

  #retryFailed(retried?: Set<StoppingSpare>): boolean {
    let started = false
    for (const entry of Array.from(this.#stopping)) {
      if (!entry.failed || entry.terminated || retried?.has(entry)) continue
      retried?.add(entry)
      this.#beginStop(entry)
      started = true
    }
    return started
  }

  #hasUnstopped(): boolean {
    for (const entry of this.#stopping) if (!entry.terminated) return true
    return false
  }

  dispose(): void {
    this.#disposed = true
    this.discard()
  }

  async settled(): Promise<void> {
    const retried = new Set<StoppingSpare>()
    this.#retryFailed(retried)
    await Promise.all(Array.from(this.#stopping, (entry) => entry.stop))
    if (this.#retryFailed(retried)) {
      await Promise.all(Array.from(this.#stopping, (entry) => entry.stop))
    }
    const errors = Array.from(this.#stopping)
      .filter((entry) => entry.failed)
      .map((entry) => entry.error)
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, "unused thread Worker stops failed")
  }
}

async function stopSpare({ worker, exit }: Spare, onTerminated: () => void): Promise<void> {
  worker.onmessage = null
  worker.onerror = null
  const stopped: unknown = worker.terminate()
  if (stopped !== undefined) await stopped
  onTerminated()
  const proof = Promise.withResolvers<boolean>()
  exit.whenExited(proof.resolve)
  exit.expectIdleExit(stopped)
  if (!(await proof.promise)) throw new Error("unused thread Worker exit is unproven")
}
