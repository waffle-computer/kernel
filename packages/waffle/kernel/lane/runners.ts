/** The page's side of the lanes: it starts and ends Workers for programs that run JavaScript in their realm. */
import type { BellOf } from "../core.ts"
import type { CountedMemory } from "../page/counted-memory.ts"
import { tellClock } from "../worker/page-clock.ts"
import { Bell, L } from "./layout.ts"
import type { RunnerInit } from "./messages.ts"

interface Running {
  readonly worker: Worker
  /** The words of its lane, only for a report. */
  readonly words: Int32Array
  /** Its lane is not counted any more. */
  readonly uncount: (() => void) | undefined
}

export class Runners {
  private readonly running = new Map<number, Running>()
  constructor(
    private readonly bell: BellOf,
    /** Makes the Worker for one program. */
    private readonly make: () => Worker,
    private readonly counted: CountedMemory | undefined,
  ) {}

  /** `onLost`: there is no such Worker, or it had an error, perhaps before it could take a program. */
  start(number: number, init: RunnerInit, onLost: (number: number) => void): void {
    const lose = (why: string): void => {
      console.error(`runner ${number}: ${why}`)
      onLost(number)
    }
    const { control, window } = init.lane
    let uncount: (() => void) | undefined
    let worker: Worker | undefined
    try {
      uncount = this.counted?.add(control.byteLength + window.byteLength)
      worker = this.make()
      tellClock(worker)
      worker.onerror = (event) => lose(event.message)
      worker.postMessage(init, [init.port])
      this.running.set(number, { worker, words: new Int32Array(control), uncount })
    } catch (error) {
      worker?.terminate()
      uncount?.()
      lose(String(error))
    }
  }
  /**
   * The program of this one is gone. Its realm may be changed in any way, so nobody uses it again. Its lane stops counting now, although
   * the browser may keep the Worker for a moment longer, and in WebKit for good: these have no Web Lock that would tell.
   */
  end(number: number): void {
    const running = this.running.get(number)
    this.running.delete(number)
    running?.worker.terminate()
    running?.uncount?.()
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
    for (const number of Array.from(this.running.keys())) this.end(number)
  }
}
