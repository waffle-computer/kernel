import { MAX_RUNTIME_THREADS, THREAD_SLOT_WAIT_MS } from "../../../core/control/thread-limits.ts"
import type { ThreadLaunchPayload } from "../../../proc/owner/thread-spawns.ts"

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

/** A launch that found the page at its cap, waiting for an image to stop. */
interface QueuedLaunch {
  readonly payload: ThreadLaunchPayload
  /** The slot wait passed: the launch fails once no image is stopping. */
  expired: boolean
  readonly timer: ReturnType<typeof setTimeout>
}

/**
 * The page side of `thread-spawn`. Every reservation the owner hands over is either bound to an
 * image or reported failed, so the owner never holds a thread id nothing will run. The runtime
 * cap counts an image from its launch until its stop witness: a stopping image still holds its
 * Worker, filesystem lane and memory. A launch at the cap waits in order for a place. It keeps
 * waiting while any image is stopping, since each stop settles, and otherwise fails after the
 * slot wait, as the owner's process cap does.
 */
export class ProcessThreadImages {
  #running = 0
  /** Counted images whose stop began. */
  #stopping = 0
  #queued: QueuedLaunch[] = []

  constructor(
    private readonly steps: ThreadImageSteps,
    private readonly replies: ThreadSpawnReplies,
    private readonly slotWaitMs = THREAD_SLOT_WAIT_MS,
  ) {}

  /** Threads counted against the runtime cap. */
  get running(): number {
    return this.#running
  }

  /** Launches waiting for a place under the runtime cap. */
  get queued(): number {
    return this.#queued.length
  }

  launch(payload: ThreadLaunchPayload): void {
    if (this.#running < MAX_RUNTIME_THREADS && !this.#queued.length) {
      this.#start(payload)
      return
    }
    const entry: QueuedLaunch = {
      payload,
      expired: false,
      timer: setTimeout(() => {
        entry.expired = true
        this.#serveQueue()
      }, this.slotWaitMs),
    }
    this.#queued.push(entry)
  }

  #start(payload: ThreadLaunchPayload): void {
    this.#running++
    void this.#launch(payload)
  }

  /** Start queued launches while places are free, then fail expired ones if none can free. */
  #serveQueue(): void {
    while (this.#queued.length && this.#running < MAX_RUNTIME_THREADS) {
      const entry = this.#queued.shift()!
      clearTimeout(entry.timer)
      this.#start(entry.payload)
    }
    if (this.#stopping) return
    const expired = this.#queued.filter((entry) => entry.expired)
    if (!expired.length) return
    this.#queued = this.#queued.filter((entry) => !entry.expired)
    for (const entry of expired) this.replies.threadFailed(entry.payload.ticket)
  }

  #released(): void {
    this.#running--
    this.#serveQueue()
  }

  async #launch(payload: ThreadLaunchPayload): Promise<void> {
    const image = await this.#admitted(payload)
    if (!image) {
      this.#released()
      return
    }
    let stopping = false
    void image.stopping.then(() => {
      stopping = true
      this.#stopping++
    })
    const release = () => {
      if (stopping) this.#stopping--
      this.#released()
    }
    void image.stopped.then(release, release)
    if (await image.started.catch(() => false)) this.replies.threadReady(image.key)
  }

  /** The admitted image, or undefined once the spawn was reported failed. */
  async #admitted(payload: ThreadLaunchPayload): Promise<BuiltThreadImage | undefined> {
    let image: BuiltThreadImage | undefined
    try {
      image = await this.steps.build(payload)
      image.admit()
      return image
    } catch (error) {
      this.replies.threadFailed(payload.ticket)
      this.replies.report(error)
      if (image) this.#abort(image)
      return undefined
    }
  }

  #abort(image: BuiltThreadImage): void {
    try {
      image.abort()
    } catch (error) {
      this.replies.report(error)
    }
  }
}
