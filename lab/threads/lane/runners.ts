/** The page's side of the lanes: it keeps a few Workers ready for programs that run JavaScript in their realm. */
import type { WorkerSetup } from "../../combined/join.ts"
import type { BellOf } from "../../combined/kernel/kernel.ts"
import { MAX_WORKERS } from "../../combined/kernel/layout.ts"
import type { RunnerSetup } from "./lane-host.ts"
import { makeLane } from "./layout.ts"
import type { RunnerInit } from "./runner.ts"
import type { ToLaneWorker } from "./worker.ts"

/** The number of the Worker that answers all lanes. The others count from 0 up. */
export const LANES = MAX_WORKERS - 1

export class Runners {
  private readonly workers = new Map<number, Worker>()
  private next = 0
  constructor(private readonly bell: BellOf, private readonly spare: number, private readonly spins?: number) {}

  /** Starts the Worker that answers, with the first runners. */
  begin(worker: Worker, setup: WorkerSetup): void {
    this.stop()
    const runners = Array.from({ length: this.spare }, () => this.make())
    const message: ToLaneWorker = { setup, lanes: { runners, spins: this.spins } }
    worker.postMessage(message, runners.map(({ port }) => port))
  }
  /** The program of this one is gone. Its realm may be changed in any way, so nobody uses it again. */
  replace(spent: number, answerer: Worker | undefined): void {
    this.workers.get(spent)?.terminate()
    this.workers.delete(spent)
    const runner = this.make()
    const message: ToLaneWorker = { runner }
    answerer?.postMessage(message, [runner.port])
  }
  private make(): RunnerSetup {
    const number = this.next++
    const worker = new Worker("/runner.js", { type: "module" })
    const { port1, port2 } = new MessageChannel()
    const lane = makeLane(this.bell.words.buffer as SharedArrayBuffer)
    const init: RunnerInit = { lane, port: port2, spins: this.spins }
    worker.onerror = (event) => console.error(`runner ${number}: ${event.message}`)
    worker.postMessage(init, [port2])
    this.workers.set(number, worker)
    return { number, lane, port: port1 }
  }
  stop(): void {
    for (const worker of this.workers.values()) worker.terminate()
    this.workers.clear()
  }
}
