/** What the page does for a running kernel: more Workers when programs want them, and the news that the disk Worker is gone. */
import { Undertaker } from "./burial.ts"
import { Files, Kernel, type KernelLayout, DISK_OWNER, G, PAGE_OWNER } from "../core.ts"
import { waitOnPage } from "../events/page-waits.ts"
import { addFeatures } from "../features.ts"
import { lifeLock, watchSite } from "../../store/disk/disk-watch.ts"
import { whenReleased } from "../../store/disk/web-locks.ts"

const LOOK_MS = 250
const LOCK_LIMIT_MS = 1_000

/** The kernel that it looks after, as the page holds it. */
export interface Charge {
  readonly memory: SharedArrayBuffer
  readonly at: KernelLayout
  /** Its name, for locks. */
  readonly run: string
  readonly options: { readonly volume?: string; readonly workers?: number }
  /** The Workers for programs besides the first, by number. */
  readonly more: ReadonlyMap<number, Worker>
  /** Workers for programs that cannot take any yet. */
  readonly starting: number
  tables(make: () => Kernel): Kernel
  startMore(): void
}

export class Care {
  readonly kernel: Kernel
  readonly files: Files
  readonly undertaker: Undertaker
  private stopped = false
  private readonly ended = new AbortController()

  constructor(private readonly runtime: Charge) {
    addFeatures()
    this.kernel = runtime.tables(() => new Kernel(runtime.memory, runtime.at, PAGE_OWNER))
    this.files = new Files(runtime.memory, runtime.at, PAGE_OWNER + 1)
    this.files.lock.onDropped = this.kernel.mutex.onDropped
    this.files.lock.mayPark = this.kernel.mutex.mayPark = false
    this.undertaker = new Undertaker(this.kernel, this.files)
    if (runtime.options.volume) this.watchDisk()
    void this.watch()
  }
  private watchDisk(): void {
    void whenReleased(navigator.locks, lifeLock(this.runtime.run)).then(() => {
      if (!this.stopped) return this.undertaker.loseDisk(DISK_OWNER)
    })
    void watchSite(this.files.w, this.ended.signal).catch((error: unknown) =>
      console.error("no sign when the site is cleared:", error),
    )
  }
  get workers(): number {
    return this.runtime.more.size + 1
  }
  private async watch(): Promise<void> {
    const { kernel, runtime } = this
    const limit = runtime.options.workers ?? 1
    while (!this.stopped) {
      const now = Atomics.load(kernel.words, G.Demand)
      const { starting } = runtime
      for (
        let missing = Math.min(limit - this.workers, kernel.missingWorkers(starting));
        missing > 0;
        missing--
      )
        runtime.startMore()
      // Tells the Workers whether it makes sense to wait for another one.
      kernel.room = Math.max(0, limit - this.workers + runtime.starting)
      const waiting = waitOnPage(kernel.words, G.Demand, now, LOOK_MS)
      // WebKit loses some wake-ups.
      if (waiting.async)
        await Promise.race([waiting.value, new Promise((resolve) => setTimeout(resolve, LOOK_MS))])
    }
  }
  /** End one of the Workers that `watch` started. */
  async end(number: number): Promise<void> {
    const worker = this.runtime.more.get(number)!
    await this.undertaker.condemn({
      worker,
      number,
      gone: whenReleased(navigator.locks, `${this.runtime.run}-${number}`),
    })
  }
  /** Whoever has the lock finishes its change first. If it never does, the Workers are ended without a mark. */
  async stop(): Promise<void> {
    this.stopped = true
    this.ended.abort()
    await this.kernel.whenTaken(() => this.kernel.dismissAll(), LOCK_LIMIT_MS)
  }
}
