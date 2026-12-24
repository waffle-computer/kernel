/** The page's side of the lanes: it starts and ends Workers for programs that run JavaScript in their realm. */
import { type Locks, whenReleased } from "../../store/disk/web-locks.ts"
import type { WorkerSetup } from "../worker/join.ts"
import { type BellOf, MAX_WORKERS } from "../core.ts"
import { tellClock } from "../worker/page-clock.ts"
import { Bell, L, Reply, Turn } from "./layout.ts"
import type { RunnerInit, RunnerLost, RunnerSetup, ToLaneWorker } from "./messages.ts"

/** The number of the Worker that answers all lanes. The others count from 0 up. */
export const LANES = MAX_WORKERS - 1

interface Running {
  readonly worker: Worker
  /** The words of its lane, only for a report. */
  readonly words: Int32Array
}
export interface RunnersOptions {
  /** Makes the Worker for one program. */
  readonly make: () => Worker
  readonly spare: number
  readonly spins?: number | undefined
  readonly locks: Locks
  /** The first part of the names of their Web Locks. Nobody else has such names. */
  readonly name: string
  /** The whole system has ended. */
  readonly ended: AbortSignal
}

export class Runners {
  private readonly running = new Map<number, Running>()
  private started = 0
  constructor(
    private readonly bell: BellOf,
    private readonly options: RunnersOptions,
  ) {}

  /** Starts the Worker that answers. It asks for the others. */
  begin(worker: Worker, setup: WorkerSetup): void {
    const { spare, spins } = this.options
    const message: ToLaneWorker = { setup, lanes: { spare, spins } }
    worker.postMessage(message)
  }
  /** `onLost`: there is no such Worker, it had an error before it could take a program, or it has ended by itself. */
  start(number: number, init: RunnerInit, onLost: (lost: RunnerLost) => void): void {
    let hasLived = false
    const lose = (why: string): void => {
      console.error(`runner ${number}: ${why}`)
      this.end(number)
      onLost({ lost: number, hasLived })
    }
    try {
      const { make, name, locks, ended } = this.options
      const worker = make()
      const lockName = `${name}-${this.started++}`
      tellClock(worker)
      worker.onerror = ({ message }) => {
        // A program goes on after an error that nobody has caught, like any page.
        if (hasLived) console.error(`runner ${number}: ${message}`)
        else lose(message)
      }
      // Only the first message is from the Worker. The program can send others.
      worker.onmessage = () => {
        worker.onmessage = null
        hasLived = true
        const tell = (): void => {
          if (this.running.get(number)?.worker === worker) lose("has ended by itself")
        }
        // It fails only when nobody wants to know any more.
        whenReleased(locks, lockName, ended).then(tell, () => {})
      }
      const setup: RunnerSetup = { ...init, lockName }
      worker.postMessage(setup, [init.port])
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
    return lines.concat(`bell: rings ${this.bell.words[Bell.Rings]}`)
  }
  /** Ends all of them. Nobody answers their calls any more, and WebKit keeps a Worker that sleeps. */
  stop(): void {
    for (const { worker, words } of this.running.values()) {
      worker.terminate()
      words[L.Reply] = Reply.Gone
      Atomics.store(words, L.Turn, Turn.Program)
      Atomics.notify(words, L.Turn)
    }
    this.running.clear()
  }
}
