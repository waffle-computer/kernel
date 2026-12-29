/**
 * The first Workers load their scripts while the page starts. Until claimed they may be ended at any time.
 * The disk Worker may also link its module, without writing to the tables.
 */
import type { DiskAccess } from "./own/disk-access.ts"
import type { PrepareDisk } from "./disk-messages.ts"
import { createModuleWorker, type WorkerSource } from "../../browser/worker/source.ts"

/** Answers a Worker from this source that nobody else has. */
export interface MakeWorker {
  (source: WorkerSource): Worker
  prepareDisk?(source: WorkerSource, start: (worker: Worker) => DiskAccess): FirstDisk | undefined
}
/** Sends only to the Worker that was asked to take the lifetime lock. */
export interface FirstDisk {
  readonly access: DiskAccess
  send(setup: PrepareDisk): boolean
}
interface First {
  readonly source: WorkerSource
  readonly worker: Worker
  readonly onFailure: (event: Event) => void
  access?: DiskAccess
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
  private waitingFor(source: WorkerSource): First | undefined {
    return Array.from(this.waiting).find((one) => one.source === source)
  }
  private send(first: First, message: PrepareDisk): boolean {
    try {
      first.worker.postMessage(message)
      return true
    } catch {
      this.endOne(first)
      return false
    }
  }
  private prepareDisk(
    source: WorkerSource,
    start: (worker: Worker) => DiskAccess,
  ): FirstDisk | undefined {
    const first = this.waitingFor(source)
    if (!first) return undefined
    try {
      const access = start(first.worker)
      first.access = access
      return { access, send: (setup) => this.waiting.has(first) && this.send(first, setup) }
    } catch {
      this.endOne(first)
      return undefined
    }
  }
  readonly make: MakeWorker = Object.assign(this.claim.bind(this), {
    prepareDisk: this.prepareDisk.bind(this),
  })
  private claim(source: WorkerSource): Worker {
    const first = this.waitingFor(source)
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
    first.access?.end()
    first.worker.terminate()
  }
  private leave(first: First): void {
    this.waiting.delete(first)
    first.worker.removeEventListener("error", first.onFailure)
  }
}
