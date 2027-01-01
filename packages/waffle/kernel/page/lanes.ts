/**
 * The page's part of programs that bring JavaScript of their own: which files those are, where their adapters are, and the
 * Workers that they run in. A page loads this file with the first of them.
 */
import type { NumberedAdapter, PageAdapter } from "../lane/adapters.ts"
import type { Handing } from "../lane/handing.ts"
import type {
  RefusedStart,
  RunnerInit,
  RunnerNews,
  Starting,
  ToLaneWorker,
} from "../lane/messages.ts"
import { safeHanding } from "../lane/sent-ports.ts"
import type { Adapted, AdaptedFile } from "../late/adapted.ts"
import { LANES } from "../tables/layout.ts"
import type { WorkerSetup } from "../worker/start/join.ts"
import { Runners, type RunnersOptions } from "./runners.ts"

export interface LanesOptions extends RunnersOptions {
  readonly adapted: Adapted
  /** How many Workers wait for the next program with each adapter. */
  readonly spare?: number | undefined
  /** Tries before an end of a lane goes to sleep. */
  readonly spins?: number | undefined
  /** Otherwise what is safe in this browser. */
  readonly handing?: Handing | undefined
  /** What makes their calls. */
  readonly module: WebAssembly.Module
}
const SPARE = 1
/** An adapter under a number, for as long as files have it and starts need it. */
interface Known {
  readonly number: number
  readonly adapter: PageAdapter
  /** What takes it back from each file that has it. */
  readonly files: Set<() => void>
  /** The Workers have heard that no file has it. From the next file on it has another number. */
  isUnused: boolean
}

export class Lanes {
  private readonly known = new Map<number, Known>()
  /** The last number that was given. 0 stands for no adapter. */
  private last = 0
  private readonly runners: Runners
  /** The Worker that answers. */
  private worker: Worker | undefined

  constructor(private readonly options: LanesOptions) {
    this.runners = new Runners(options)
  }

  /** Programs start from this file with the adapter from now on, as long as it has the contents that it has. Answers how to take that back, or nothing when there is no room. */
  adapt(file: AdaptedFile, adapter: PageAdapter): (() => void) | undefined {
    const known = this.knownAs(adapter)
    const { number, files } = known
    const undo = this.options.adapted.add(file, number)
    if (!undo) {
      this.lookAgain(known)
      return undefined
    }
    files.add(undo)
    return () => {
      undo()
      files.delete(undo)
      this.lookAgain(known)
    }
  }
  private knownAs(adapter: PageAdapter): Known {
    const all = Array.from(this.known.values())
    const found = all.find((each) => each.adapter === adapter && !each.isUnused)
    if (found) return found
    const known = { number: ++this.last, adapter, files: new Set<() => void>(), isUnused: false }
    this.known.set(known.number, known)
    this.send({ adapter: numbered(known) })
    return known
  }
  /** Workers wait for the programs of an adapter until no file has it. One that gets other contents loses it and has it again at once. */
  private lookAgain(known: Known): void {
    queueMicrotask(() => {
      if (known.isUnused || known.files.size > 0) return
      known.isUnused = true
      this.send({ unused: known.number })
    })
  }

  /** Starts the Worker that answers. It asks for the others. Those of the one before are gone. */
  begin(worker: Worker, setup: WorkerSetup): void {
    const { spare = SPARE, spins, handing = safeHanding(), module } = this.options
    this.runners.stop()
    this.worker = worker
    for (const { number, isUnused } of this.known.values()) if (isUnused) this.known.delete(number)
    const adapters = Array.from(this.known.values(), numbered)
    const lanes = { spare, awaitsFirst: this.last === 0, spins, handing, adapters, module }
    worker.postMessage({ setup, lanes } satisfies ToLaneWorker)
  }
  hear(from: Worker, data: RunnerNews): void {
    if ("wanted" in data) this.start(from, data)
    else if ("waiting" in data) this.runners.give(data.waiting, data.given)
    else if ("starting" in data) this.connect(data.starting)
    else if ("spent" in data) this.runners.end(data.spent)
    else if ("unneeded" in data) this.known.delete(data.unneeded)
    else this.tellRefused(data.refused)
  }
  private start(from: Worker, { wanted, init }: { wanted: number; init: RunnerInit }): void {
    // There is no Worker for a program, or none any more.
    this.runners.start(wanted, init, (lost) => {
      if (from === this.worker) this.send(lost)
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
    return this.known.get(number)!.adapter
  }
  describe(): readonly string[] {
    return this.runners.describe()
  }
  look(): void {
    this.runners.look()
  }
  stop(): void {
    this.runners.stop()
  }
}
const numbered = ({ number, adapter: { url, connect } }: Known): NumberedAdapter => ({
  number,
  url,
  connects: connect !== undefined,
})
