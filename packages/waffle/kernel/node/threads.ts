/** The threads of one runtime. Nothing of it is left once all of them have ended. */
import type { Ask } from "./locks.ts"
import { HostWorker } from "./thread.ts"

/**
 * They end within milliseconds. Only one that never comes out of WebAssembly stays, which Bun can't stop. The process can't end by
 * itself then: once a thread was told to end, `unref()` does nothing in Bun.
 */
const LIMIT_MS = 5000

export class Threads {
  private readonly all = new Set<HostWorker>()
  constructor(private readonly ask: Ask) {}

  start(entry: URL): Worker {
    const worker = new HostWorker(entry, this.ask)
    this.all.add(worker)
    void worker.exited.then(() => this.all.delete(worker))
    return worker
  }
  /** Settled when all that were told to end have done so. Answers how many never will. Each of those keeps the process alive. */
  async ended(limitMs = LIMIT_MS): Promise<number> {
    const late = Promise.withResolvers<void>()
    const timer = setTimeout(late.resolve, limitMs)
    await Promise.race([Promise.all(Array.from(this.all, ({ exited }) => exited)), late.promise])
    clearTimeout(timer)
    return this.all.size
  }
}
