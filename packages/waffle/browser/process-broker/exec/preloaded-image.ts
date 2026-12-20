import { lifetimeLocks } from "../../../core/lifetime.js"
import {
  bunWorkers,
  WorkerLifetimeType,
  type WorkerLifetimeReply,
} from "../../../core/worker-exit-lock.js"
import type { LaunchedTicket, Ticket } from "../../../memory/reservations.js"
import type { PreloadedProgram } from "../../../proc/supervisor/kept-images.js"
import { ProcessErrno, ProcessError } from "../../../proc/types.js"
import { attemptEach } from "../../../proc/worker-broker.js"
import { WorkerMessageType } from "../../worker/message-types.js"
import { IMAGE_PRELOAD, type ImagePreload } from "../../worker/preload.js"
import type { RuntimeWorkerMessage } from "../../worker.js"
import {
  installInterimWorkerHandlers,
  isPreparedWorker,
  WorkerExitObserver,
  type PreparedWorker,
} from "../worker-image.js"

/** A Worker that has not answered by now never will. It loads its script and the module's memory. */
const ANSWER_MS = 60_000

/**
 * How long the end of an `exec` waits for its Worker's exit, and for `terminate()` itself. The
 * charge waits for the proof.
 */
const EXIT_MS = 1000

type Answer = Extract<
  RuntimeWorkerMessage,
  { type: typeof WorkerMessageType.IMAGE_PRELOADED } | WorkerLifetimeReply
>

/** A host such as Node returns a promise from `terminate()`. It can stay pending for good. */
function endWorker(
  worker: Worker,
  exit: WorkerExitObserver | undefined,
  report: (error: unknown) => void,
): void {
  try {
    const stopped: unknown = worker.terminate()
    exit?.expectIdleExit(stopped)
    void Promise.resolve(stopped).catch(report)
  } catch (error) {
    report(error)
  }
}

/** Settles the charge with the Worker's exit, however late that comes, and holds nothing else. */
function settleOnExit(exit: WorkerExitObserver, charge: LaunchedTicket): Promise<void> {
  return new Promise((resolve) => {
    exit.whenExited((proven) => {
      charge.stopped(proven)
      resolve()
    })
  })
}

/**
 * The Worker an `exec` starts before it gives up the old program. It holds the new program's memory
 * and knows nothing else about the process. This object alone owns the Worker, its exit proof and
 * the ledger's charge, until an image takes over all three. Admission can roll back until the post.
 * Even a throwing post may have delivered the module, so only exit proof returns the charge then.
 */
export class PreloadedImage implements PreloadedProgram {
  readonly #answered = Promise.withResolvers<void>()
  readonly #exit: WorkerExitObserver
  readonly #adopted: boolean
  readonly #limit?: ReturnType<typeof setTimeout>
  readonly #charge: LaunchedTicket
  private readonly worker: Worker
  #failure?: { readonly error: unknown }
  #stopping?: Promise<void>
  #handedOver = false

  constructor(
    readonly module: WebAssembly.Module,
    readonly ticket: Ticket,
    target: Worker | PreparedWorker,
    private readonly report: (error: unknown) => void,
    answerMs = ANSWER_MS,
    stopUnassigned?: (prepared: PreparedWorker) => void,
  ) {
    const prepared = isPreparedWorker(target) ? target : undefined
    const worker: Worker = isPreparedWorker(target) ? target.worker : target
    this.worker = worker
    this.#exit = prepared ? prepared.exit : new WorkerExitObserver()
    this.#adopted = prepared !== undefined
    let request: ImagePreload
    try {
      if (prepared?.interim?.failure) throw prepared.interim.failure.error
      if (this.#exit.settled) {
        throw new ProcessError(ProcessErrno.IO, "the new program's Worker ended before its start")
      }
      request = this.#prepare()
      this.#limit = setTimeout(
        () =>
          this.#fail(
            new ProcessError(ProcessErrno.IO, "the new program's Worker did not start in time"),
          ),
        answerMs,
      )
      this.#charge = ticket.launched()
      PreloadedImage.#watchExit(this.#exit, new WeakRef(this))
    } catch (error) {
      // No module left the page. WorkerAdmissions aborts the ticket when we rethrow.
      clearTimeout(this.#limit)
      if (stopUnassigned && (this.#adopted || this.#exit.armed)) {
        this.#handedOver = true
        stopUnassigned({ worker, exit: this.#exit })
        throw error
      }
      const failures = attemptEach([
        () => this.#exit.cancel(),
        () => (worker.onmessage = null),
        () => (worker.onerror = null),
      ])
      endWorker(worker, undefined, report)
      for (const failure of failures) report(failure)
      throw error
    }
    try {
      worker.postMessage(request)
    } catch (error) {
      this.#fail(error)
    }
  }

  #prepare(): ImagePreload {
    const { worker, module } = this
    // An exec that was withdrawn looks at the answer only when it asks again, if it does.
    this.#answered.promise.catch(() => {})
    if (!this.#adopted) this.#exit.watchClose(worker)
    worker.onmessage = ({ data }: MessageEvent<Answer>) => this.#receive(data)
    worker.onerror = (event) => {
      event.preventDefault()
      this.#fail(
        new ProcessError(ProcessErrno.IO, "the new program's Worker failed to start", {
          cause: event.error,
        }),
      )
    }
    const locks = this.#exit.armed || bunWorkers ? undefined : lifetimeLocks()
    return {
      type: IMAGE_PRELOAD,
      module,
      ...(locks ? { lifetime: this.#exit.armLifetime(locks) } : {}),
    }
  }

  /** The observer outlives a handover, so it must not keep this object. */
  static #watchExit(exit: WorkerExitObserver, ref: WeakRef<PreloadedImage>): void {
    exit.whenExited((proven) => {
      const image = ref.deref()
      if (proven && image) image.#exited()
    })
  }

  async ready(): Promise<void> {
    await this.#answered.promise
    if (this.#failure) throw this.#failure.error
  }

  runs(module: WebAssembly.Module | undefined): boolean {
    return this.module === module
  }

  /** The process image owns all of this from here on. */
  handOver(): PreparedWorker {
    if (this.#stopping) throw new ProcessError(ProcessErrno.SRCH, "the new program was stopped")
    this.#handedOver = true
    clearTimeout(this.#limit)
    const interim = installInterimWorkerHandlers(this.worker, this.#exit)
    return { worker: this.worker, exit: this.#exit, charge: this.#charge, interim }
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

  /** The Worker is gone without a word, so it can't run the program. */
  #exited(): void {
    if (this.#handedOver || this.#stopping) return
    this.#fail(new ProcessError(ProcessErrno.IO, "the new program's Worker ended before its start"))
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
    const exited = settleOnExit(this.#exit, this.#charge)
    endWorker(this.worker, this.#exit, this.report)
    const bound = Promise.withResolvers<void>()
    const limit = setTimeout(bound.resolve, EXIT_MS)
    await Promise.race([exited, bound.promise])
    clearTimeout(limit)
  }
}
