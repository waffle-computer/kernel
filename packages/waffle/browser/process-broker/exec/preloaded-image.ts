import { lifetimeLocks } from "../../../core/lifetime.js"
import {
  bunWorkers,
  WorkerLifetimeType,
  type WorkerLifetimeReply,
} from "../../../core/worker-exit-lock.js"
import type { Ticket } from "../../../memory/reservations.js"
import type { PreloadedProgram } from "../../../proc/supervisor/kept-images.js"
import { ProcessErrno, ProcessError } from "../../../proc/types.js"
import { WorkerMessageType } from "../../worker/message-types.js"
import { IMAGE_PRELOAD, type ImagePreload } from "../../worker/preload.js"
import type { RuntimeWorkerMessage } from "../../worker.js"
import { WorkerExitObserver } from "../worker-image.js"

/** A Worker that has not answered by now never will. It loads its script and the module's memory. */
const ANSWER_MS = 60_000

/** How long the end of an `exec` waits for its Worker's exit. The ledger waits for the proof. */
const EXIT_MS = 1000

type Answer = Extract<
  RuntimeWorkerMessage,
  { type: typeof WorkerMessageType.IMAGE_PRELOADED } | WorkerLifetimeReply
>

/**
 * The Worker an `exec` starts before it gives up the old program. It holds the new program's memory
 * and the ledger's charge for it, and knows nothing else about the process. Either an image takes it
 * over, or `stop` ends it and returns the charge.
 */
export class PreloadedImage implements PreloadedProgram {
  readonly #answered = Promise.withResolvers<void>()
  readonly #exit = new WorkerExitObserver()
  readonly #limit: ReturnType<typeof setTimeout>
  #failure?: { readonly error: unknown }
  #stopping?: Promise<void>
  #handedOver = false

  constructor(
    readonly module: WebAssembly.Module,
    readonly ticket: Ticket,
    private readonly worker: Worker,
    private readonly report: (error: unknown) => void,
    answerMs = ANSWER_MS,
  ) {
    // An exec that was withdrawn looks at the answer only when it asks again, if it does.
    this.#answered.promise.catch(() => {})
    this.#limit = setTimeout(
      () =>
        this.#fail(
          new ProcessError(ProcessErrno.IO, "the new program's Worker did not start in time"),
        ),
      answerMs,
    )
    this.#exit.watchClose(worker)
    worker.onmessage = ({ data }: MessageEvent<Answer>) => this.#receive(data)
    worker.onerror = (event) => {
      event.preventDefault()
      this.#fail(
        new ProcessError(ProcessErrno.IO, "the new program's Worker failed to start", {
          cause: event.error,
        }),
      )
    }
    const locks = bunWorkers ? undefined : lifetimeLocks()
    const request: ImagePreload = {
      type: IMAGE_PRELOAD,
      module,
      ...(locks ? { lifetime: this.#exit.armLifetime(locks) } : {}),
    }
    try {
      worker.postMessage(request)
    } catch (error) {
      this.#fail(error)
    }
  }

  async ready(): Promise<void> {
    await this.#answered.promise
    if (this.#failure) throw this.#failure.error
  }

  runs(module: WebAssembly.Module | undefined): boolean {
    return this.module === module
  }

  /** The process image owns the Worker from here on, with its exit proof. */
  handOver(): { readonly worker: Worker; readonly exit: WorkerExitObserver } {
    if (this.#stopping) throw new ProcessError(ProcessErrno.SRCH, "the new program was stopped")
    this.#handedOver = true
    this.#settle()
    return { worker: this.worker, exit: this.#exit }
  }

  stop(): Promise<void> {
    if (this.#handedOver) return Promise.resolve()
    return (this.#stopping ??= this.#end())
  }

  #receive(data: Answer): void {
    if (data.type === WorkerLifetimeType.REPORT) return this.#exit.identify(data)
    if (data.type !== WorkerMessageType.IMAGE_PRELOADED) return
    if (data.errno) return this.#fail(new ProcessError(data.errno, "no memory for the new program"))
    clearTimeout(this.#limit)
    this.#answered.resolve()
  }

  #fail(error: unknown): void {
    this.#failure ??= { error }
    this.#answered.reject(error)
    void this.stop()
  }

  #settle(): void {
    clearTimeout(this.#limit)
    this.worker.onmessage = null
    this.worker.onerror = null
  }

  async #end(): Promise<void> {
    this.#settle()
    this.#answered.reject(new ProcessError(ProcessErrno.SRCH, "the new program was stopped"))
    const exited = Promise.withResolvers<void>()
    this.#exit.whenExited((proven) => {
      this.#refund(proven)
      exited.resolve()
    })
    try {
      const stopped: unknown = this.worker.terminate()
      if (stopped !== undefined) await stopped
      this.#exit.expectIdleExit(stopped)
    } catch (error) {
      this.report(error)
    }
    const limit = setTimeout(exited.resolve, EXIT_MS)
    await exited.promise
    clearTimeout(limit)
  }

  #refund(proven: boolean): void {
    if (proven) return this.ticket.abort()
    this.ticket.launched().stopped(false)
  }
}
