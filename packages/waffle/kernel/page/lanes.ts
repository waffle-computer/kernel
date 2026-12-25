/**
 * The page's part of programs that bring JavaScript of their own: which files those are, where their adapters are, and the
 * Workers that they run in. A page loads this file with the first of them.
 */
import type { NumberedAdapter, PageAdapter } from "../lane/adapters.ts"
import type {
  RefusedStart,
  RunnerInit,
  RunnerNews,
  Starting,
  ToLaneWorker,
} from "../lane/messages.ts"
import { Runners, type RunnersOptions } from "../lane/runners.ts"
import type { Adapted, AdaptedFile } from "../late/adapted.ts"
import { type Kernel, LANES } from "../core.ts"
import type { WorkerSetup } from "../worker/join.ts"

export interface LanesOptions extends RunnersOptions {
  readonly kernel: Kernel
  readonly adapted: Adapted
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
    this.runners = new Runners(options, (killed) => this.send({ killed }))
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
    this.send({ adapter: numbered(adapter, number) })
    return number
  }

  /** Starts the Worker that answers. It asks for the others. Those of the one before are gone. */
  begin(worker: Worker, setup: WorkerSetup): void {
    const { spare = SPARE, spins } = this.options
    this.runners.stop()
    this.worker = worker
    const adapters = this.adapters.map((adapter, i) => numbered(adapter, numberAt(i)))
    worker.postMessage({ setup, lanes: { spare, spins, adapters } } satisfies ToLaneWorker)
  }
  hear(from: Worker, data: RunnerNews): void {
    if ("wanted" in data) this.start(from, data)
    else if ("starting" in data) this.connect(data.starting)
    else if ("spent" in data) this.runners.end(data.spent)
    else this.tellRefused(data.refused)
  }
  private start(from: Worker, { wanted, init }: { wanted: number; init: RunnerInit }): void {
    // The browser gives no Worker for a program.
    this.runners.start(wanted, init, (lost) => {
      if (from === this.worker) this.send({ lost })
    })
  }
  private connect(starting: Starting): void {
    void this.runners.connect(starting, this.adapterOf(starting.adapter).connect!)
  }
  private send(message: ToLaneWorker): void {
    this.worker?.postMessage(message)
    // It sleeps, and reads its messages when it is woken.
    this.options.kernel.wakeWorker(LANES)
  }
  private tellRefused({ program, adapter, why }: RefusedStart): void {
    const { name, url } = this.adapterOf(adapter)
    this.options.onError(
      new Error(`${program} can't run, because its adapter ${name} (${url}) failed: ${why}`),
    )
  }
  private adapterOf(number: number): PageAdapter {
    return this.adapters[number - numberAt(0)]!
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
const numbered = ({ url, connect }: PageAdapter, number: number): NumberedAdapter => ({
  number,
  url,
  connects: connect !== undefined,
})
