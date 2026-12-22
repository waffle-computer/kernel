import type { RuntimeWorkerMessage } from "../browser/worker/contracts.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { bytes, declareSharedMemoryPlatform } from "../memory/reservations.js"
import { OwnerPageType } from "../proc/owner/message-types.js"
import type { OwnerPageMessage } from "../proc/owner/service.js"
import { bounded } from "../testing/page-runner/driver.js"
import { swapGlobalWorker } from "./helpers/test-worker.js"

export const sleepPlatform = declareSharedMemoryPlatform({
  kind: "bounded",
  budgetBytes: bytes(512 * 1024 * 1024),
  counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
})

export const SLEPT: string[] = [
  OwnerPageType.SLEEP_BEGIN,
  OwnerPageType.SLEEP_COMMITTED,
  OwnerPageType.IMAGE_SETTLED,
]
export const WOKE: string[] = [OwnerPageType.WAKE_REQUEST, OwnerPageType.WAKE_COMMITTED]

const traced = new Set<string>([
  OwnerPageType.SLEEP_BEGIN,
  OwnerPageType.SLEEP_COMMITTED,
  OwnerPageType.SLEEP_ABORTED,
  OwnerPageType.WAKE_REQUEST,
  OwnerPageType.WAKE_REJECTED,
  OwnerPageType.WAKE_COMMITTED,
])

/** Observe the built-in owner without handing the process service to an adapter. */
export class SleepObserver {
  readonly trace: string[] = []
  readonly hints: string[] = []
  private readonly sources = new Set<number>()
  private changed = Promise.withResolvers<void>()
  readonly restore: () => void

  constructor() {
    const guest = ({ data }: MessageEvent<RuntimeWorkerMessage>) => this.guest(data)
    const owner = ({ data }: MessageEvent<OwnerPageMessage>) => this.owner(data)
    this.restore = swapGlobalWorker(
      class extends Worker {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options)
          if (options?.name === "waffle-preview1") this.addEventListener("message", guest)
          if (options?.name === "waffle-process-owner") this.addEventListener("message", owner)
        }
      },
    )
  }

  private guest({ type }: RuntimeWorkerMessage): void {
    if (type !== WorkerMessageType.SLEEP_ELIGIBLE && type !== WorkerMessageType.SLEEP_REFUSED)
      return
    this.hints.push(type)
    this.advance()
  }

  private owner(data: OwnerPageMessage): void {
    if (data.type === OwnerPageType.SLEEP_COMMITTED) this.sources.add(data.joinKey.sourceImageKey)
    const settled = data.type === OwnerPageType.IMAGE_SETTLED && this.sources.delete(data.key)
    if (!settled && !traced.has(data.type)) return
    this.trace.push(data.type)
    this.advance()
  }

  private advance(): void {
    const { resolve } = this.changed
    this.changed = Promise.withResolvers<void>()
    resolve()
  }

  /** Wait for the total number of source images that settled after a committed sleep. */
  settled(count: number, exit: Promise<unknown>): Promise<void> {
    return this.reach(this.trace, OwnerPageType.IMAGE_SETTLED, count, exit)
  }

  /** Wait for the total number of wakes the owner withdrew. */
  rejected(count: number, exit: Promise<unknown>): Promise<void> {
    return this.reach(this.trace, OwnerPageType.WAKE_REJECTED, count, exit)
  }

  committed(count: number, exit: Promise<unknown>): Promise<void> {
    return this.reach(this.trace, OwnerPageType.WAKE_COMMITTED, count, exit)
  }

  refused(count: number, exit: Promise<unknown>): Promise<void> {
    return this.reach(this.hints, WorkerMessageType.SLEEP_REFUSED, count, exit)
  }

  /** Wait for a program parked in a read that could sleep. */
  eligible(count: number, exit: Promise<unknown>): Promise<void> {
    return this.reach(this.hints, WorkerMessageType.SLEEP_ELIGIBLE, count, exit)
  }

  refusals(): number {
    return this.hints.filter((type) => type === WorkerMessageType.SLEEP_REFUSED).length
  }

  private async reach(
    events: readonly string[],
    type: string,
    count: number,
    exit: Promise<unknown>,
  ): Promise<void> {
    let exited = false
    const ended = exit.then(() => {
      exited = true
    })
    const wait = async () => {
      while (!exited && events.filter((event) => event === type).length < count)
        await Promise.race([this.changed.promise, ended])
    }
    try {
      await bounded(wait(), 30_000, `${type} ${count}`)
    } catch (cause) {
      throw new Error(`No ${type} ${count} after ${this.trace.join(", ")}`, { cause })
    }
    if (exited) throw new Error(`Process ended before ${type} ${count}`)
  }
}
