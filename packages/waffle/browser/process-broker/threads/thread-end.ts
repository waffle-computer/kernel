import { isDefaultWorkerSource, RuntimeService, type WorkerSource } from "../../worker/source.js"
import type { ThreadWorkerRecord } from "./worker-record.js"

/** How long a returned thread's Worker has to prove that the thread ended. */
export const THREAD_END_WAIT_MS = 250

/**
 * Which Worker sources are worth waiting for. Waffle's own always is. An embedder's source may
 * wrap the bootstrap in a way that never sends `THREAD_ENDED`, so one that missed and has never
 * sent it isn't waited for again until it does.
 */
export class ThreadEndWaits {
  /** Embedders' sources: whether each has ever sent `THREAD_ENDED`. */
  readonly #sent = new Map<WorkerSource, boolean>()

  constructor(private readonly waitMs = THREAD_END_WAIT_MS) {}

  expects(source: WorkerSource): boolean {
    return this.#sent.get(source) !== false
  }

  sent(source: WorkerSource): void {
    if (!isDefaultWorkerSource(RuntimeService.Preview1, source)) this.#sent.set(source, true)
  }

  /** Whether `worker`'s thread ended within the limit, before anything else stopped the Worker. */
  async wait({ ended, source }: Pick<ThreadWorkerRecord, "ended" | "source">): Promise<boolean> {
    const limit = setTimeout(() => {
      this.#missed(source)
      ended.resolve(false)
    }, this.waitMs)
    try {
      return await ended.promise
    } finally {
      clearTimeout(limit)
    }
  }

  #missed(source: WorkerSource): void {
    if (isDefaultWorkerSource(RuntimeService.Preview1, source) || this.#sent.has(source)) return
    this.#sent.set(source, false)
  }
}
