import {
  MAX_RUNTIME_THREADS,
  THREAD_EXIT_STOP_GRACE_MS,
  THREAD_IMAGE_STOP_WAIT_MS,
} from "../../../core/control/thread-limits.ts"
import type { ThreadLaunchPayload } from "../../../proc/owner/thread-spawns.ts"
import { ProcessErrno, ProcessError } from "../../../proc/types.ts"
import { HOST_CLOCK, type ThreadImageClock } from "./clock.ts"
import { noRoom } from "./memory-room.ts"

/** A thread image the page built and bound to its owner reservation, but has not started yet. */
export interface BuiltThreadImage {
  readonly key: number
  /**
   * Post the Worker its start. Throws when the image cannot be admitted. The image is the owner's
   * already, so its retirement answers the spawn, and the launch is not tried again.
   */
  admit(): void
  /**
   * Ends an image that was never admitted: no Worker runs guest code and its charges return.
   * Returns a settlement promise when owner retirement or Worker cleanup is still in flight.
   */
  abort(): Promise<void> | void
  /** True once the image reports its start section ran; false when it stops first. */
  readonly started: Promise<boolean>
  /** Settles once the image's stop began; an image aborted before its start never settles it. */
  readonly stopping: Promise<void>
  /** The thread is over: its Worker stopped, or waits for the process's next thread. */
  readonly stopped: Promise<void>
  /** The exit of the image's own new Worker. Absent when it runs on one that was idle. */
  readonly workerExited?: Promise<void>
}

/** The Workers that ended threads left for the next ones. Each still has its place on the page. */
export interface IdleThreadWorkers {
  /** Whether `build` will run `payload` on one, so that the launch needs no new place. */
  serves(payload: ThreadLaunchPayload): boolean
  /** Begin to stop one to make room. False without one. */
  evict(): boolean
}

const NO_IDLE_WORKERS: IdleThreadWorkers = { serves: () => false, evict: () => false }

/**
 * How the page builds a thread image. `ProcessImages` supplies the production steps through its
 * one image launcher (`launchOwnedWorker` and the same Worker entry), never a second launch path.
 */
export interface ThreadImageSteps {
  /**
   * Attach the image's park lane, wait cells, sockets, filesystem sibling lane and owner request
   * area, ticket the shared memory alias, and construct its Worker through the image launcher. The
   * owner's attachment binds the reservation (`ADMIT_THREAD` with the payload's ticket), which
   * happens once. So a build throws that it found no room only while nothing is bound.
   */
  build(
    payload: ThreadLaunchPayload,
    onAbort?: (settling: Promise<void>) => void,
  ): Promise<BuiltThreadImage>
  readonly idle?: IdleThreadWorkers
}

/** The owner messages a thread launch answers with. */
export interface ThreadSpawnReplies {
  threadReady(key: number): void
  threadFailed(ticket: number): void
  report(error: unknown): void
}

/** How long launches wait for leaving images; tests shorten both. */
export interface ThreadImageWaits {
  /** A launch with no room waits at most this long from its first refusal. */
  readonly stopMs: number
  /** An announced image counts as leaving for at most this long before its stop begins. */
  readonly exitGraceMs: number
}

const PRODUCTION_WAITS: ThreadImageWaits = {
  stopMs: THREAD_IMAGE_STOP_WAIT_MS,
  exitGraceMs: THREAD_EXIT_STOP_GRACE_MS,
}

/** A launch that found no room while an image was leaving, waiting for that image to stop. */
interface QueuedLaunch {
  readonly payload: ThreadLaunchPayload
  /** The clock's time by which the launch fails, fixed when it first found no room. */
  readonly deadline: number
  readonly cancel: () => void
}

/** A launch on its way to an image; `deadline` once it has waited for room. */
interface Launch {
  readonly payload: ThreadLaunchPayload
  readonly deadline?: number
  /** It takes an idle Worker, whose place on the page is already counted. */
  readonly reuses?: boolean
}

/** The spawn's process, epoch or reservation went away first: the owner already answered it. */
function gone(error: unknown): boolean {
  return error instanceof ProcessError && error.errno === ProcessErrno.AGAIN
}

/**
 * The page side of `thread-spawn`. Every reservation the owner hands over is either bound to an
 * image or reported failed, so the owner never holds a thread id nothing will run.
 *
 * A Worker holds memory from its launch until its exit, whether or not a thread has it, so the
 * runtime cap and the memory ledger count it until then. An image is leaving once its stop began,
 * or for `THREAD_EXIT_STOP_GRACE_MS` after its thread announced its exit; a Worker without a thread
 * is leaving once its stop began. A launch with no room stops an idle Worker if nothing is leaving.
 * It waits, in order, only while something is leaving, and for at most `THREAD_IMAGE_STOP_WAIT_MS`
 * from when it first found no room, since a stop can hang; with nothing leaving it fails at once.
 */
export class ProcessThreadImages {
  #running = 0
  /** Admitted images without a stop witness. */
  readonly #live = new Set<number>()
  /** Live images whose stop began, or whose thread announced its exit within the grace. */
  readonly #leaving = new Set<number>()
  /** Live images whose thread announced its exit; one announcement gets one grace. */
  readonly #announced = new Set<number>()
  /** The grace of each announced image whose stop has not begun. */
  readonly #graces = new Map<number, () => void>()
  /** Workers without a thread whose stop began. */
  #workersLeaving = 0
  #queued: QueuedLaunch[] = []
  #disposed = false

  constructor(
    private readonly steps: ThreadImageSteps,
    private readonly replies: ThreadSpawnReplies,
    private readonly waits: ThreadImageWaits = PRODUCTION_WAITS,
    private readonly clock: ThreadImageClock = HOST_CLOCK,
  ) {}

  /** Thread Workers counted against the runtime cap, idle ones included. */
  get running(): number {
    return this.#running
  }

  /** Launches waiting for a leaving image to stop. */
  get queued(): number {
    return this.#queued.length
  }

  launch(payload: ThreadLaunchPayload): void {
    if (this.#disposed) return
    const launch = { payload }
    if (this.#queued.length) this.#enqueue(launch)
    else if (this.#hasPlace(payload)) this.#start(launch)
    else this.#refuse(launch)
  }

  /** The stop of a Worker without a thread began; `exited` settles once it is gone. */
  workerLeaving(exited: Promise<void>): void {
    this.#workersLeaving++
    void exited.then(() => {
      this.#workersLeaving--
      this.#serveQueue()
    })
  }

  /** Image `key`'s thread announced its exit: its stop should begin within the grace. */
  exiting(key: number): void {
    if (!this.#live.has(key) || this.#announced.has(key)) return
    this.#announced.add(key)
    if (this.#leaving.has(key)) return
    this.#leaving.add(key)
    const cancelGrace = this.clock.after(this.waits.exitGraceMs, () => {
      this.#graces.delete(key)
      this.#leaving.delete(key)
      this.#serveQueue()
    })
    this.#graces.set(key, cancelGrace)
  }

  /** Main image `mainImage`'s process stopped or replaced its image: its queued launches fail. */
  cancel(mainImage: number): void {
    const cancelled = this.#queued.filter((entry) => entry.payload.mainImage === mainImage)
    if (!cancelled.length) return
    this.#queued = this.#queued.filter((entry) => entry.payload.mainImage !== mainImage)
    for (const entry of cancelled) entry.cancel()
    for (const entry of cancelled) this.#failed(entry.payload)
  }

  /** The runtime is going away: queued launches end with it and nothing more launches. */
  dispose(): void {
    this.#disposed = true
    for (const entry of this.#queued) entry.cancel()
    for (const cancelGrace of this.#graces.values()) cancelGrace()
    this.#queued = []
    this.#graces.clear()
    this.#announced.clear()
  }

  #hasPlace(payload: ThreadLaunchPayload): boolean {
    return this.#running < MAX_RUNTIME_THREADS || this.#idle.serves(payload)
  }

  get #idle(): IdleThreadWorkers {
    return this.steps.idle ?? NO_IDLE_WORKERS
  }

  get #anyLeaving(): boolean {
    return this.#leaving.size > 0 || this.#workersLeaving > 0
  }

  #start({ payload, deadline }: Launch): void {
    // The build takes the idle Worker in this same turn.
    const reuses = this.#idle.serves(payload)
    if (!reuses) this.#running++
    void this.#launch({ payload, deadline, reuses })
  }

  #refuse(launch: Launch): void {
    if (this.#anyLeaving || this.#idle.evict()) this.#enqueue(launch)
    else this.#failed(launch.payload)
  }

  /** Wait for room until the launch's deadline, set the first time it found none. */
  #enqueue({ payload, deadline = this.clock.now() + this.waits.stopMs }: Launch): void {
    const remaining = deadline - this.clock.now()
    if (remaining <= 0) return this.#failed(payload)
    const entry: QueuedLaunch = {
      payload,
      deadline,
      cancel: this.clock.after(remaining, () => {
        this.#queued = this.#queued.filter((queued) => queued !== entry)
        this.#failed(payload)
      }),
    }
    this.#queued.push(entry)
  }

  /**
   * Answer a launch that will not run. Every launch that fails or leaves the queue ends here, so
   * the room it held or the place it kept in line goes to the next queued launch.
   */
  #failed(payload: ThreadLaunchPayload): void {
    this.replies.threadFailed(payload.ticket)
    this.#serveQueue()
  }

  #stopping(key: number): void {
    if (!this.#live.has(key)) return
    this.#graces.get(key)?.()
    this.#graces.delete(key)
    this.#leaving.add(key)
  }

  /** A Worker is gone: its place on the page is free. */
  #vacate(): void {
    this.#running--
    this.#serveQueue()
  }

  #stopped(key: number): void {
    this.#live.delete(key)
    this.#leaving.delete(key)
    this.#announced.delete(key)
    this.#graces.get(key)?.()
    this.#graces.delete(key)
    this.#serveQueue()
  }

  /** Room may have freed: start queued launches while there is room, or fail them if none can. */
  #serveQueue(): void {
    while (this.#queued.length && this.#hasPlace(this.#queued[0]!.payload)) {
      const { payload, deadline, cancel } = this.#queued.shift()!
      cancel()
      this.#start({ payload, deadline })
    }
    if (!this.#queued.length || this.#anyLeaving || this.#idle.evict()) return
    const failed = this.#queued
    this.#queued = []
    for (const entry of failed) entry.cancel()
    for (const entry of failed) this.#failed(entry.payload)
  }

  async #launch(launch: Launch): Promise<void> {
    const image = await this.#admitted(launch)
    if (!image) return
    const key = image.key
    void image.workerExited?.then(() => this.#vacate())
    this.#live.add(key)
    void image.stopping.then(() => this.#stopping(key))
    const stopped = () => this.#stopped(key)
    void image.stopped.then(stopped, stopped)
    if (await image.started.catch(() => false)) this.replies.threadReady(key)
  }

  /** The admitted image, or undefined once the launch was refused, queued or reported failed. */
  async #admitted(launch: Launch): Promise<BuiltThreadImage | undefined> {
    let image: BuiltThreadImage | undefined
    let deferredAbort: Promise<void> | undefined
    try {
      image = await this.steps.build(launch.payload, (settling) => {
        deferredAbort = settling
      })
      // A runtime disposed while the image was built admits nothing more.
      if (this.#disposed) return this.#discard(launch, image)
      image.admit()
      return image
    } catch (error) {
      if (image) this.#discard(launch, image)
      else if (deferredAbort) this.#deferVacate(launch, deferredAbort)
      else if (!launch.reuses) this.#running--
      this.#buildFailed(launch, error, image !== undefined)
      return undefined
    }
  }

  /** End an image that was never admitted and free its place once any abort settlement completes. */
  #discard(launch: Launch, image: BuiltThreadImage): undefined {
    const settling = this.#abort(image)
    if (settling) {
      this.#deferVacate(launch, settling)
      return undefined
    }
    if (!launch.reuses) this.#running--
    return undefined
  }

  /**
   * Keep `#anyLeaving` true until `settling` resolves, decrementing `#running` (for non-reused
   * Workers) strictly before `workerLeaving` decrements `#workersLeaving` and runs `#serveQueue`.
   */
  #deferVacate(launch: Launch, settling: Promise<void>): void {
    const release = () => {
      if (!launch.reuses) this.#running--
    }
    this.workerLeaving(settling.then(release, release))
  }

  #buildFailed(launch: Launch, error: unknown, bound: boolean): void {
    if (this.#disposed) return
    const full = noRoom(error)
    if (full && !bound) return this.#refuse(launch)
    if (!full && !gone(error)) this.replies.report(error)
    this.#failed(launch.payload)
  }

  #abort(image: BuiltThreadImage): Promise<void> | undefined {
    try {
      return image.abort() ?? undefined
    } catch (error) {
      this.replies.report(error)
      return undefined
    }
  }
}
