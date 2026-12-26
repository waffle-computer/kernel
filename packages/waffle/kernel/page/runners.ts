/** The page's side of the lanes: it starts and ends Workers for programs that run JavaScript in their realm. */
import { createModuleWorker, type WorkerSource } from "../../browser/worker/source.ts"
import { type KeptLock, type Locks, whenReleased } from "../../store/disk/web-locks.ts"
import type { BellOf } from "../core.ts"
import type { CountedMemory } from "./counted-memory.ts"
import { excuse, OtherBuild } from "./needs-reload.ts"
import { TABLES_VERSION } from "../tables-version.ts"
import { type StartLimit, within } from "./start-limit.ts"
import { tellClock } from "../worker/page-clock.ts"
import { reasonOf } from "../worker/script/error.ts"
import { Bell, L, Reply, Turn } from "../lane/layout.ts"
import type { RunnerInit, RunnerLives, RunnerLost, RunnerSetup } from "../lane/messages.ts"

interface Running {
  readonly worker: Worker
  /** The words of its lane, for its end and for a report. */
  readonly words: Int32Array
  /** Ends the wait for its first message. */
  readonly spoke: () => void
  /** Its lane is not counted any more. */
  readonly uncount: (() => void) | undefined
}
export interface RunnersOptions {
  readonly bell: BellOf
  /** Of the Worker for one program. */
  readonly source: WorkerSource
  readonly counted: CountedMemory | undefined
  readonly locks: Locks
  /** The names of their own Web Locks begin with its name. Nobody else has such names. */
  readonly pageLock: KeptLock
  /** How long each may take before it says that it lives. */
  readonly startLimit?: StartLimit | undefined
  /** This page can start no Worker any more. */
  readonly onNeedsReload: (error: unknown) => void
  readonly onError: (error: unknown) => void
  /** The whole system has ended. */
  readonly ended: AbortSignal
}

export class Runners {
  private readonly running = new Map<number, Running>()
  private started = 0
  /** Those in a row that have said nothing. */
  private silent = 0
  private needsReload = false
  constructor(private readonly options: RunnersOptions) {}

  /** Its Worker has other Web Locks, so the page could not tell whether it lives. */
  private async hearOfLocks(changesBefore: number): Promise<void> {
    try {
      await excuse(this.options.pageLock, changesBefore)
    } catch (error) {
      this.giveUp(error)
    }
  }
  private giveUp(error: unknown): void {
    if (!this.needsReload) this.options.onNeedsReload(error)
    this.needsReload = true
  }
  /** The browser may end a Worker without a word before it has its lock. One that is only slow must not begin later. */
  private async hearFirst(spoken: Promise<void>, lose: (why: string) => void): Promise<void> {
    try {
      await within(spoken, "it", { ...this.options.startLimit, failures: this.silent })
    } catch (error) {
      this.silent++
      lose((error as Error).message)
    }
  }
  /** `onLost`: there is no such Worker, it had an error before it could take a program, or it has ended by itself. */
  start(number: number, init: RunnerInit, onLost: (lost: RunnerLost) => void): void {
    let hasLived = false
    const drop = (): void => {
      this.end(number)
      onLost({ lost: number, hasLived })
    }
    const lose = (why: string): void => {
      console.error(`runner ${number}: ${why}`)
      drop()
    }
    /** The browser can't make one. That isn't the program's fault, so the app hears why. */
    const fail = (why: string): void => {
      this.options.onError(new Error(`the Worker for a program with an adapter: ${why}`))
      drop()
    }
    if (this.needsReload) return lose("the page needs a reload first")
    const { control, window } = init.lane
    let uncount: (() => void) | undefined
    try {
      const { source, counted, pageLock, locks, ended } = this.options
      uncount = counted?.add(control.byteLength + window.byteLength)
      const { changes } = pageLock
      const { promise: spoken, resolve: spoke } = Promise.withResolvers<void>()
      const worker = createModuleWorker(source)
      const lockName = `${pageLock.name}-lane-${this.started++}`
      tellClock(worker)
      worker.onerror = (event) => {
        // A program goes on after an error that nobody has caught, like any page.
        if (hasLived) console.error(`runner ${number}: ${event.message}`)
        else fail(reasonOf(source, event))
      }
      // Only the first message is from the Worker. The program can send others.
      worker.onmessage = ({ data }: MessageEvent<RunnerLives>) => {
        worker.onmessage = null
        spoke()
        this.silent = 0
        if ("otherLocks" in data) {
          lose("has other Web Locks than the page")
          return void this.hearOfLocks(changes)
        }
        if ("otherBuild" in data) {
          lose("its script is from another build than the page")
          return this.giveUp(new OtherBuild("the Worker for one program"))
        }
        hasLived = true
        const tell = (): void => {
          if (this.running.get(number)?.worker === worker) lose("has ended by itself")
        }
        // It fails only when nobody wants to know any more.
        whenReleased(locks, lockName, ended).then(tell, () => {})
      }
      const setup: RunnerSetup = {
        ...init,
        version: TABLES_VERSION,
        lockName,
        pageLock: pageLock.name,
      }
      this.running.set(number, { worker, words: new Int32Array(control), spoke, uncount })
      worker.postMessage(setup, [init.port])
      void this.hearFirst(spoken, lose)
    } catch (error) {
      // Without a Worker there is none to end.
      if (!this.running.has(number)) uncount?.()
      fail(String(error))
    }
  }
  /**
   * The program of this one is gone. Its realm may be changed in any way, so nobody uses it again. Its lane stops counting now, although
   * the browser may keep the Worker for a moment longer, and in WebKit for good.
   */
  end(number: number): void {
    const running = this.running.get(number)
    if (!running) return
    const { worker, words, spoke, uncount } = running
    this.running.delete(number)
    spoke()
    worker.terminate()
    uncount?.()
    // WebKit keeps a Worker that sleeps, and perhaps nobody answers its call any more.
    words[L.Reply] = Reply.Gone
    Atomics.store(words, L.Turn, Turn.Program)
    Atomics.notify(words, L.Turn)
  }
  /** For a report about a program that never comes back. */
  describe(): string[] {
    const lines = Array.from(
      this.running,
      ([number, { words }]) =>
        `lane ${number}: turn ${words[L.Turn]}, asleep ${words[L.Asleep]}, attention ${words[L.Attention]}, import ${words[L.Import]}, reply ${words[L.Reply]}, result ${words[L.Result]}, news ${words[L.News]}`,
    )
    return lines.concat(`bell: rings ${this.options.bell.words[Bell.Rings]}`)
  }
  stop(): void {
    for (const number of Array.from(this.running.keys())) this.end(number)
  }
}
