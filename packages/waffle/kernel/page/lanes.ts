/**
 * The page's part of programs that bring JavaScript of their own: which files those are, where their adapters are, and the
 * Workers that they run in. A page loads this file with the first of them.
 */
import type { NumberedAdapter, PageAdapter } from "../lane/adapters.ts"
import { LANES } from "../lane/number.ts"
import type { RefusedStart, RunnerInit, RunnerNews, ToLaneWorker } from "../lane/messages.ts"
import { Runners } from "../lane/runners.ts"
import type { Adapted, AdaptedFile } from "../late/adapted.ts"
import type { BellOf, Kernel } from "../core.ts"
import type { WorkerSetup } from "../worker/join.ts"
import type { CountedMemory } from "./counted-memory.ts"

export interface LanesOptions {
  readonly kernel: Kernel
  readonly bell: BellOf
  readonly adapted: Adapted
  /** Makes the Worker for one program. */
  readonly make: () => Worker
  readonly counted: CountedMemory | undefined
  /** How many Workers wait for a program. */
  readonly spare?: number | undefined
  /** Tries before an end of a lane goes to sleep. */
  readonly spins?: number | undefined
  readonly onError: (error: unknown) => void
}
const SPARE = 1

export class Lanes {
  private readonly adapters: PageAdapter[] = []
  private readonly runners: Runners
  /** The Worker that answers. */
  private worker: Worker | undefined

  constructor(private readonly options: LanesOptions) {
    this.runners = new Runners(options.bell, options.make, options.counted)
  }

  /** There may be programs that can't go on without the Worker that answers. */
  get isUsed(): boolean {
    return this.adapters.length > 0
  }
  /** Programs start from this file with the adapter from now on, as long as it has the contents that it has. Answers how to take that back, or nothing when there is no room. */
  adapt(file: AdaptedFile, adapter: PageAdapter): (() => void) | undefined {
    return this.options.adapted.add(file, this.numberOf(adapter))
  }
  private numberOf(adapter: PageAdapter): number {
    const known = this.adapters.indexOf(adapter)
    if (known >= 0) return numberAt(known)
    const number = numberAt(this.adapters.push(adapter) - 1)
    this.send({ adapter: { number, url: adapter.url } })
    return number
  }

  /** Starts the Worker that answers. It asks for the others. Those of the one before are gone. */
  begin(worker: Worker, setup: WorkerSetup): void {
    const { spare = SPARE, spins } = this.options
    this.runners.stop()
    this.worker = worker
    const adapters = this.adapters.map(({ url }, i): NumberedAdapter => ({
      number: numberAt(i),
      url,
    }))
    worker.postMessage({ setup, lanes: { spare, spins, adapters } } satisfies ToLaneWorker)
  }
  hear(from: Worker, data: RunnerNews): void {
    if ("wanted" in data) this.start(from, data)
    else if ("spent" in data) this.runners.end(data.spent)
    else this.tellRefused(data.refused)
  }
  private start(from: Worker, { wanted, init }: { wanted: number; init: RunnerInit }): void {
    // The browser gives no Worker for a program.
    this.runners.start(wanted, init, (lost) => {
      if (from === this.worker) this.send({ lost })
    })
  }
  private send(message: ToLaneWorker): void {
    this.worker?.postMessage(message)
    // It sleeps, and reads its messages when it is woken.
    this.options.kernel.wakeWorker(LANES)
  }
  private tellRefused({ program, adapter, why }: RefusedStart): void {
    const { name, url } = this.adapters[adapter - numberAt(0)]!
    this.options.onError(
      new Error(`${program} can't run, because its adapter ${name} (${url}) failed: ${why}`),
    )
  }
  describe(): readonly string[] {
    return this.runners.describe()
  }
  stop(): void {
    this.runners.stop()
  }
}
/** 0 stands for no adapter. */
const numberAt = (index: number): number => index + 1
