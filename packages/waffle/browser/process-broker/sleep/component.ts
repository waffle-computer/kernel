import type { SleepPageMessage } from "../../../proc/owner/service-messages.js"
import { ProcessErrno, ProcessError } from "../../../proc/types.js"
import type { RuntimeWorkerMessage } from "../../worker/contracts.js"
import type { RuntimeChild } from "../image-records.js"

/** What the page uses of the component's module. */
export type SleepComponentModule = Pick<typeof import("./page.js"), "createPageSleep">
type SleepHost = Parameters<SleepComponentModule["createPageSleep"]>[0]
type LoadedSleep = ReturnType<SleepComponentModule["createPageSleep"]>

const loadSleepComponent = (): Promise<SleepComponentModule> => import("./page.js")

/**
 * The page's idle sleep, loaded before the first launch of a program that can sleep. An image can
 * only sleep once `ready` is true, so until then no process sleeps and every question about
 * sleepers has its answer here.
 */
export class SleepComponent {
  #loading?: Promise<void>
  #page?: LoadedSleep
  #exposed = false
  readonly #disposal = new AbortController()

  constructor(
    private readonly host: () => SleepHost,
    private readonly importModule: () => Promise<SleepComponentModule> = loadSleepComponent,
  ) {}

  get ready(): boolean {
    return this.#page !== undefined
  }

  /**
   * Launches share one load. A failed load refuses the launches that wait for it, and the next
   * launch loads again. `signal` and disposal end the wait, not the load.
   */
  async load(signal?: AbortSignal): Promise<void> {
    if (this.#page) return
    const disposal = this.#disposal.signal
    const stop = signal ? AbortSignal.any([disposal, signal]) : disposal
    stop.throwIfAborted()
    const stopped = Promise.withResolvers<never>()
    const cancel = () => stopped.reject(stop.reason)
    stop.addEventListener("abort", cancel, { once: true })
    try {
      await Promise.race([(this.#loading ??= this.#create()), stopped.promise])
    } finally {
      stop.removeEventListener("abort", cancel)
    }
  }

  async #create(): Promise<void> {
    try {
      const { createPageSleep } = await this.importModule()
      if (this.#disposal.signal.aborted) return
      this.#page = createPageSleep(this.host())
      if (this.#exposed) this.#page.expose()
    } catch (cause) {
      throw new ProcessError(ProcessErrno.AGAIN, "Idle sleep could not load", { cause })
    } finally {
      this.#loading = undefined
    }
  }

  track(child: RuntimeChild): void {
    this.#page?.track(child)
  }

  retire(child: Pick<RuntimeChild, "ownerImage" | "sleep">): void {
    this.#page?.retire(child)
  }

  worker(child: RuntimeChild, data: RuntimeWorkerMessage): boolean {
    return this.#page?.worker(child, data) ?? false
  }

  receive(message: SleepPageMessage): void {
    this.#page?.receive(message)
  }

  has(pid: number): boolean {
    return this.#page?.has(pid) ?? false
  }

  *pids(): IterableIterator<number> {
    if (this.#page) yield* this.#page.pids()
  }

  *roots(): IterableIterator<number> {
    if (this.#page) yield* this.#page.roots()
  }

  request(pid: number): boolean {
    return this.#page?.request(pid) ?? false
  }

  /** One-way. A component that loads later starts exposed and lets nothing sleep. */
  expose(): void {
    this.#exposed = true
    this.#page?.expose()
  }

  quiesce(pid: number): Promise<void> | undefined {
    return this.#page?.quiesce(pid)
  }

  stop(pid: number): Promise<void> | undefined {
    return this.#page?.stop(pid)
  }

  dispose(): Promise<void> | undefined {
    this.#disposal.abort(new Error("Process admission is closed"))
    return this.#page?.dispose()
  }
}
