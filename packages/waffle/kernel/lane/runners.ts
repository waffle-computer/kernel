/** The page's side of the lanes: it starts and ends Workers for programs that run JavaScript in their realm. */
import { MessageChannelConstructor } from "../../proc/intrinsics/channels.ts"
import { type Locks, whenReleased } from "../../store/disk/web-locks.ts"
import type { BellOf } from "../core.ts"
import type { CountedMemory } from "../page/counted-memory.ts"
import type { AdapterOptions } from "../page/types/programs.ts"
import { tellClock } from "../worker/page-clock.ts"
import { textOf } from "./adapters.ts"
import { Bell, L } from "./layout.ts"
import type { Connection, RunnerInit, Starting } from "./messages.ts"

export interface RunnersOptions {
  readonly bell: BellOf
  /** Makes the Worker for one program. */
  readonly make: () => Worker
  readonly counted: CountedMemory | undefined
  readonly locks: Locks
  /** No other page has a lock whose name begins with it. */
  readonly lockName: string
}
/** The page has a port to its program. */
interface Connected {
  readonly pid: number
  /** The Worker has it for as long as it lives. */
  readonly lock: string
  readonly ended: AbortController
}
interface Running {
  readonly worker: Worker
  /** The words of its lane, only for a report. */
  readonly words: Int32Array
  /** Its lane is not counted any more. */
  readonly uncount: (() => void) | undefined
  connected?: Connected
}

export class Runners {
  private readonly running = new Map<number, Running>()
  /** By process, until what ran in it has ended. */
  private readonly ending = new Map<number, Promise<void>>()
  private connections = 0
  constructor(
    private readonly options: RunnersOptions,
    /** The Worker that answers hears that the page has ended this one. */
    private readonly tellKilled: (number: number) => void,
  ) {}

  /** `onLost`: there is no such Worker, or it had an error, perhaps before it could take a program. */
  start(number: number, init: RunnerInit, onLost: (number: number) => void): void {
    const lose = (why: string): void => {
      console.error(`runner ${number}: ${why}`)
      onLost(number)
    }
    const { counted, make } = this.options
    const { control, window } = init.lane
    let uncount: (() => void) | undefined
    let worker: Worker | undefined
    try {
      uncount = counted?.add(control.byteLength + window.byteLength)
      worker = make()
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
  /** Gives the program of this one a port. It may be over by then, or `connect` ends it. */
  async connect(
    { runner, pid, parentPid }: Starting,
    connect: NonNullable<AdapterOptions["connect"]>,
  ): Promise<void> {
    const running = this.running.get(runner)
    // With `exec` a process has one program after the other, and the page never sees two at once.
    await this.ending.get(pid)
    if (!running || this.running.get(runner) !== running) return
    const lock = `${this.options.lockName}-program-${this.connections++}`
    const ended = new AbortController()
    running.connected = { pid, lock, ended }
    // The page's end never moves: Firefox loses messages of a port that came from elsewhere.
    const { port1, port2 } = new MessageChannelConstructor()
    const kill = (): void => {
      if (this.running.get(runner) !== running) return
      this.end(runner)
      this.tellKilled(runner)
    }
    let answer: Connection = { port: port2, lock }
    try {
      connect({ pid, parentPid, port: port1, ended: ended.signal, kill })
    } catch (error) {
      answer = { failed: textOf(error) }
    }
    running.worker.postMessage(answer, "port" in answer ? [answer.port] : [])
  }
  /**
   * The program of this one is gone. Its realm may be changed in any way, so nobody uses it again. Its lane stops counting now, although
   * the browser may keep the Worker for a moment longer, and in WebKit for good. Only one with a port has a Web Lock that tells.
   */
  end(number: number): void {
    const running = this.running.get(number)
    if (!running) return
    const { worker, uncount, connected } = running
    this.running.delete(number)
    worker.terminate()
    uncount?.()
    if (connected) this.finish(connected)
  }
  /** Chromium lets a script that computes go on for two seconds after `terminate`. Only the lock tells when it is gone. */
  private finish({ pid, lock, ended }: Connected): void {
    const gone = whenReleased(this.options.locks, lock).then(() => {
      if (this.ending.get(pid) === gone) this.ending.delete(pid)
      ended.abort()
    })
    this.ending.set(pid, gone)
  }
  /** For a report about a program that never comes back. */
  describe(): string[] {
    const lines = Array.from(
      this.running,
      ([number, { words }]) =>
        `lane ${number}: turn ${words[L.Turn]}, asleep ${words[L.Asleep]}, attention ${words[L.Attention]}, import ${words[L.Import]}, reply ${words[L.Reply]}, result ${words[L.Result]}, news ${words[L.News]}`,
    )
    const { words } = this.options.bell
    return lines.concat(`bell: rings ${words[Bell.Rings]}, asleep ${words[Bell.Asleep]}`)
  }
  stop(): void {
    for (const number of Array.from(this.running.keys())) this.end(number)
  }
}
