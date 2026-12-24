/** The page's side of the lanes: it starts and ends Workers for programs that run JavaScript in their realm. */
import { createModuleWorker, type WorkerSource } from "../../browser/worker/source.ts"
import type { WorkerSetup } from "../worker/join.ts"
import { type BellOf, MAX_WORKERS } from "../core.ts"
import { tellClock } from "../worker/page-clock.ts"
import { Bell, L } from "./layout.ts"
import type { RunnerInit, ToLaneWorker } from "./messages.ts"

/** The number of the Worker that answers all lanes. The others count from 0 up. */
export const LANES = MAX_WORKERS - 1

interface Running {
  readonly worker: Worker
  /** The words of its lane, only for a report. */
  readonly words: Int32Array
}

export class Runners {
  private readonly running = new Map<number, Running>()
  constructor(
    private readonly bell: BellOf,
    /** Where the Worker for one program comes from. */
    private readonly source: WorkerSource,
    private readonly spare: number,
    private readonly spins?: number,
  ) {}

  /** Starts the Worker that answers. It asks for the others. */
  begin(worker: Worker, setup: WorkerSetup): void {
    this.stop()
    const message: ToLaneWorker = { setup, lanes: { spare: this.spare, spins: this.spins } }
    worker.postMessage(message)
  }
  /** `onLost`: there is no such Worker, or it had an error, perhaps before it could take a program. */
  start(number: number, init: RunnerInit, onLost: (number: number) => void): void {
    const lose = (why: string): void => {
      console.error(`runner ${number}: ${why}`)
      onLost(number)
    }
    try {
      const worker = createModuleWorker(this.source)
      tellClock(worker)
      worker.onerror = (event) => lose(event.message)
      worker.postMessage(init, [init.port])
      this.running.set(number, { worker, words: new Int32Array(init.lane.control) })
    } catch (error) {
      lose(String(error))
    }
  }
  /** The program of this one is gone. Its realm may be changed in any way, so nobody uses it again. */
  end(number: number): void {
    this.running.get(number)?.worker.terminate()
    this.running.delete(number)
  }
  /** For a report about a program that never comes back. */
  describe(): string[] {
    const lines = Array.from(
      this.running,
      ([number, { words }]) =>
        `lane ${number}: turn ${words[L.Turn]}, asleep ${words[L.Asleep]}, attention ${words[L.Attention]}, import ${words[L.Import]}, reply ${words[L.Reply]}, result ${words[L.Result]}, news ${words[L.News]}`,
    )
    return lines.concat(
      `bell: rings ${this.bell.words[Bell.Rings]}, asleep ${this.bell.words[Bell.Asleep]}`,
    )
  }
  stop(): void {
    for (const { worker } of this.running.values()) worker.terminate()
    this.running.clear()
  }
}
