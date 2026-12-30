/** The threads of one runtime. Nothing of it is left once all of them have ended. */
import type { ForThreads } from "./folder/for-threads.ts"
import type { Ask } from "./locks.ts"
import { HostWorker } from "./thread.ts"

/**
 * They end within milliseconds. Only one that never comes out of WebAssembly stays, which Bun can't stop. The process can't end by
 * itself then: once a thread was told to end, `unref()` does nothing in Bun.
 */
const LIMIT_MS = 5000

export class Threads {
  /** With the number that each of them has. No two have the same at a time, and 0 is the page's. */
  private readonly all = new Map<HostWorker, number>()
  /** There once a folder of the computer was mounted. */
  private shared: ForThreads | undefined
  constructor(private readonly ask: Ask) {}

  start(entry: URL): Worker {
    const number = this.freeNumber()
    const worker = new HostWorker(entry, this.ask, () => this.shared?.stop(number))
    this.all.set(worker, number)
    if (this.shared) worker.tellOfFolder(this.shared.begin(number))
    void worker.exited.then(() => {
      this.shared?.ended(number)
      this.all.delete(worker)
    })
    return worker
  }
  private freeNumber(): number {
    const numbers = new Set(this.all.values())
    let number = 1
    while (numbers.has(number)) number++
    return number
  }
  /** From now on all threads can use folders of the computer. */
  share(shared: ForThreads): void {
    this.shared = shared
    for (const [worker, number] of this.all) worker.tellOfFolder(shared.begin(number))
  }
  /** Settled when all that were told to end have done so. Answers how many never will. Each of those keeps the process alive. */
  async ended(limitMs = LIMIT_MS): Promise<number> {
    const late = Promise.withResolvers<void>()
    const timer = setTimeout(late.resolve, limitMs)
    await Promise.race([
      Promise.all(Array.from(this.all.keys(), ({ exited }) => exited)),
      late.promise,
    ])
    clearTimeout(timer)
    return this.all.size
  }
}
