import { WorkerMessageType } from "../../browser/worker/message-types.js"
import { IMAGE_PRELOAD } from "../../browser/worker/preload.js"

const entry = new URL("../../browser/preview1-worker.ts", import.meta.url).href

/**
 * A program Worker that waits for the test before it makes the memory for an `exec`. Every other
 * message goes straight through.
 */
export class HeldPreloadWorker extends Worker {
  stopped = false
  /** Set by a test: `terminate()` then returns a promise, and stops the Worker once this settles. */
  holdStop?: Promise<void>
  readonly #answered = Promise.withResolvers<void>()
  #pending?: () => void

  constructor(private readonly asked: (worker: HeldPreloadWorker) => void) {
    super(entry)
    this.addEventListener("message", ({ data }) => {
      if (data?.type === WorkerMessageType.IMAGE_PRELOADED) this.#answered.resolve()
    })
  }

  override postMessage(
    message: unknown,
    options?: Transferable[] | StructuredSerializeOptions,
  ): void {
    const post = () =>
      super.postMessage(message, Array.isArray(options) ? { transfer: options } : options)
    const type =
      typeof message === "object" && message !== null && "type" in message && message.type
    if (type !== IMAGE_PRELOAD) return post()
    this.#pending = post
    this.asked(this)
  }

  /** Returns a promise only when a test holds the stop, as some hosts always do. */
  override terminate(): unknown {
    if (!this.holdStop) return this.#end()
    return this.holdStop.then(() => this.#end())
  }

  /** The Worker ends by itself, without an error. Settles once the engine has reported it. */
  async vanish(): Promise<void> {
    const closed = Promise.withResolvers<void>()
    this.addEventListener("close", () => closed.resolve(), { once: true })
    super.terminate()
    await closed.promise
  }

  #end(): void {
    this.stopped = true
    super.terminate()
  }

  /** Settles once the page has the Worker's own answer. */
  get answered(): Promise<void> {
    return this.#answered.promise
  }

  /** The Worker makes the memory as usual. */
  go(): void {
    this.#pending?.()
  }

  /** The engine has no memory left. */
  refuse(errno: number): void {
    const data = { type: WorkerMessageType.IMAGE_PRELOADED, errno }
    this.dispatchEvent(new MessageEvent("message", { data }))
  }

  /** The Worker's script does not load, or the Worker breaks later. */
  fail(): void {
    this.dispatchEvent(new ErrorEvent("error", { message: "no such script", cancelable: true }))
  }
}
