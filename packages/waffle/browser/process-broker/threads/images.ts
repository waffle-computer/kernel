import {
  MAX_RUNTIME_THREADS,
  THREAD_EXIT_STOP_GRACE_MS,
  THREAD_IMAGE_STOP_WAIT_MS,
} from "../../../core/control/thread-limits.ts"
import {
  SharedMemoryAdmissionError,
  SharedMemoryRefusalKind,
} from "../../../memory/shared-memory-refusal.ts"
import type { ThreadLaunchPayload } from "../../../proc/owner/thread-spawns.ts"
import { ProcessErrno, ProcessError } from "../../../proc/types.ts"

/** A thread image the page built but has not yet bound to its owner reservation. */
export interface BuiltThreadImage {
  readonly key: number
  /**
   * Bind the owner reservation (`ADMIT_THREAD` with the payload's ticket) and post the Worker its
   * start. From here the image is the owner's: a failure stops it, and its retirement answers the
   * spawn. Throws when the image cannot be admitted; nothing is bound then.
   */
  admit(): void
  /** Ends an image that was never admitted: no Worker runs guest code and its charges return. */
  abort(): void
  /** True once the image reports its start section ran; false when it stops first. */
  readonly started: Promise<boolean>
  /** Settles once the image's stop began; an image aborted before its start never settles it. */
  readonly stopping: Promise<void>
  /** The image's stop witness. */
  readonly stopped: Promise<void>
}

/**
 * How the page builds a thread image. `ProcessImages` supplies the production steps through its
 * one image launcher (`launchOwnedWorker` and the same Worker entry), never a second launch path.
 */
export interface ThreadImageSteps {
  /**
   * Attach the image's park lane, wait cells, sockets, filesystem sibling lane and owner request
   * area, ticket the shared memory alias, and construct its Worker through the image launcher.
   * Binds nothing.
   */
  build(payload: ThreadLaunchPayload): Promise<BuiltThreadImage>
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
  /** `performance.now()` by which the launch fails, fixed when it first found no room. */
  readonly deadline: number
  readonly timer: ReturnType<typeof setTimeout>
}

/** A launch on its way to an image; `deadline` once it has waited for room. */
interface Launch {
  readonly payload: ThreadLaunchPayload
  readonly deadline?: number
}

/** The ledger or the platform had no room for the image's memory; a stop can make room. */
function noRoom(error: unknown): boolean {
  if (error instanceof RangeError) return true
  if (!(error instanceof SharedMemoryAdmissionError)) return false
  return error.refusal.kind !== SharedMemoryRefusalKind.CONFIGURATION
}

/** The spawn's process, epoch or reservation went away first: the owner already answered it. */
function gone(error: unknown): boolean {
  return error instanceof ProcessError && error.errno === ProcessErrno.AGAIN
}

/**
 * The page side of `thread-spawn`. Every reservation the owner hands over is either bound to an
 * image or reported failed, so the owner never holds a thread id nothing will run.
 *
 * An image holds a Worker, a filesystem lane and charged memory from its launch until its stop
 * witness, so the runtime cap and the memory ledger count it until then. An image is leaving once
 * its stop began, or for `THREAD_EXIT_STOP_GRACE_MS` after its thread announced its exit. A launch
 * with no room waits, in order, only while an image is leaving, and for at most
 * `THREAD_IMAGE_STOP_WAIT_MS` from when it first found no room, since a stop can hang; with nothing
 * leaving it fails at once.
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
  readonly #graces = new Map<number, ReturnType<typeof setTimeout>>()
  #queued: QueuedLaunch[] = []
  #disposed = false

  constructor(
    private readonly steps: ThreadImageSteps,
    private readonly replies: ThreadSpawnReplies,
    private readonly waits: ThreadImageWaits = PRODUCTION_WAITS,
  ) {}

  /** Thread images counted against the runtime cap. */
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
    else if (this.#running < MAX_RUNTIME_THREADS) this.#start(launch)
    else this.#refuse(launch)
  }

  /** Image `key`'s thread announced its exit: its stop should begin within the grace. */
  exiting(key: number): void {
    if (!this.#live.has(key) || this.#announced.has(key)) return
    this.#announced.add(key)
    if (this.#leaving.has(key)) return
    this.#leaving.add(key)
    const grace = setTimeout(() => {
      this.#graces.delete(key)
      this.#leaving.delete(key)
      this.#serveQueue()
    }, this.waits.exitGraceMs)
    this.#graces.set(key, grace)
  }

  /** Main image `mainImage`'s process stopped or replaced its image: its queued launches fail. */
  cancel(mainImage: number): void {
    const cancelled = this.#queued.filter((entry) => entry.payload.mainImage === mainImage)
    if (!cancelled.length) return
    this.#queued = this.#queued.filter((entry) => entry.payload.mainImage !== mainImage)
    for (const entry of cancelled) this.#fail(entry)
  }

  /** The runtime is going away: queued launches end with it and nothing more launches. */
  dispose(): void {
    this.#disposed = true
    for (const entry of this.#queued) clearTimeout(entry.timer)
    for (const grace of this.#graces.values()) clearTimeout(grace)
    this.#queued = []
    this.#graces.clear()
    this.#announced.clear()
  }

  #start(launch: Launch): void {
    this.#running++
    void this.#launch(launch)
  }

  #refuse(launch: Launch): void {
    if (this.#leaving.size) this.#enqueue(launch)
    else this.replies.threadFailed(launch.payload.ticket)
  }

  /** Wait for room until the launch's deadline, set the first time it found none. */
  #enqueue({ payload, deadline = performance.now() + this.waits.stopMs }: Launch): void {
    const remaining = deadline - performance.now()
    if (remaining <= 0) {
      this.replies.threadFailed(payload.ticket)
      return
    }
    const entry: QueuedLaunch = {
      payload,
      deadline,
      timer: setTimeout(() => {
        this.#queued = this.#queued.filter((queued) => queued !== entry)
        this.replies.threadFailed(payload.ticket)
      }, remaining),
    }
    this.#queued.push(entry)
  }

  #fail(entry: QueuedLaunch): void {
    clearTimeout(entry.timer)
    this.replies.threadFailed(entry.payload.ticket)
  }

  #stopping(key: number): void {
    if (!this.#live.has(key)) return
    clearTimeout(this.#graces.get(key))
    this.#graces.delete(key)
    this.#leaving.add(key)
  }

  #stopped(key: number): void {
    this.#running--
    this.#live.delete(key)
    this.#leaving.delete(key)
    this.#announced.delete(key)
    clearTimeout(this.#graces.get(key))
    this.#graces.delete(key)
    this.#serveQueue()
  }

  /** Room may have freed: start queued launches while there is room, or fail them if none can. */
  #serveQueue(): void {
    while (this.#queued.length && this.#running < MAX_RUNTIME_THREADS) {
      const { payload, deadline, timer } = this.#queued.shift()!
      clearTimeout(timer)
      this.#start({ payload, deadline })
    }
    if (this.#leaving.size || !this.#queued.length) return
    const failed = this.#queued
    this.#queued = []
    for (const entry of failed) this.#fail(entry)
  }

  async #launch(launch: Launch): Promise<void> {
    const image = await this.#admitted(launch)
    if (!image) return
    const key = image.key
    this.#live.add(key)
    void image.stopping.then(() => this.#stopping(key))
    const stopped = () => this.#stopped(key)
    void image.stopped.then(stopped, stopped)
    if (await image.started.catch(() => false)) this.replies.threadReady(key)
  }

  /** The admitted image, or undefined once the launch was refused, queued or reported failed. */
  async #admitted(launch: Launch): Promise<BuiltThreadImage | undefined> {
    let image: BuiltThreadImage | undefined
    try {
      image = await this.steps.build(launch.payload)
      // A runtime disposed while the image was built admits nothing more.
      if (this.#disposed) return this.#discard(image)
      image.admit()
      return image
    } catch (error) {
      if (image) this.#discard(image)
      else this.#running--
      this.#buildFailed(launch, error)
      return undefined
    }
  }

  /** End an image that was never admitted and free its place. */
  #discard(image: BuiltThreadImage): undefined {
    this.#running--
    this.#abort(image)
    return undefined
  }

  #buildFailed(launch: Launch, error: unknown): void {
    if (this.#disposed) return
    if (noRoom(error)) {
      this.#refuse(launch)
      return
    }
    this.replies.threadFailed(launch.payload.ticket)
    if (!gone(error)) this.replies.report(error)
    this.#serveQueue()
  }

  #abort(image: BuiltThreadImage): void {
    try {
      image.abort()
    } catch (error) {
      this.replies.report(error)
    }
  }
}
