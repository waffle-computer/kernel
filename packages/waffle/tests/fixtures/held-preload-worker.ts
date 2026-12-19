import { WorkerMessageType } from "../../browser/worker/message-types.js"
import { IMAGE_PRELOAD } from "../../browser/worker/preload.js"

const entry = new URL("../../browser/preview1-worker.ts", import.meta.url).href

/**
 * A program Worker that waits for the test before it makes the memory for an `exec`. Every other
 * message goes straight through.
 */
export class HeldPreloadWorker extends Worker {
  stopped = false
  #pending?: () => void

  constructor(private readonly asked: (worker: HeldPreloadWorker) => void) {
    super(entry)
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

  override terminate(): void {
    this.stopped = true
    super.terminate()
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

  /** The Worker's script does not load. */
  fail(): void {
    this.dispatchEvent(new ErrorEvent("error", { message: "no such script", cancelable: true }))
  }
}
