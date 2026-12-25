/**
 * The Workers that every start needs. They load their scripts while the page still loads what speaks to them. Nobody has told them
 * anything yet, so they have nothing of the system, and one that nobody wants can end at any time.
 */
import { createModuleWorker, type WorkerSource } from "../../browser/worker/source.ts"

/** Answers a Worker from this source that nobody else has. */
export type MakeWorker = (source: WorkerSource) => Worker
interface First {
  readonly source: WorkerSource
  readonly worker: Worker
  readonly onFailure: (event: Event) => void
}

export class FirstWorkers {
  private readonly waiting = new Set<First>()

  /** One that fails before somebody takes it is forgotten. Whoever wants it gets a new one then, and hears from that one why it fails. */
  begin(source: WorkerSource): void {
    let worker: Worker
    try {
      worker = createModuleWorker(source)
    } catch {
      return
    }
    const onFailure = (event: Event): void => {
      // The page hears of it from the next one.
      event.preventDefault()
      this.endOne(first)
    }
    const first: First = { source, worker, onFailure }
    worker.addEventListener("error", onFailure)
    this.waiting.add(first)
  }
  readonly make: MakeWorker = (source) => {
    const first = Array.from(this.waiting).find((one) => one.source === source)
    if (!first) return createModuleWorker(source)
    this.leave(first)
    return first.worker
  }
  /** Ends those that nobody has taken. */
  readonly end = (): void => {
    for (const first of this.waiting) this.endOne(first)
  }
  private endOne(first: First): void {
    this.leave(first)
    first.worker.terminate()
  }
  private leave(first: First): void {
    this.waiting.delete(first)
    first.worker.removeEventListener("error", first.onFailure)
  }
}
