/** The page's side of the lanes: it starts and ends Workers for programs that run JavaScript in their realm. */
import { MessageChannelConstructor } from "../../proc/intrinsics/channels.ts"
import { type KeptLock, type Locks, whenReleased } from "../../store/disk/web-locks.ts"
import type { BellOf, Kernel } from "../core.ts"
import type { CountedMemory } from "../page/counted-memory.ts"
import type { AdapterOptions } from "../page/types/programs.ts"
import { tellClock } from "../worker/page-clock.ts"
import { textOf } from "./adapters.ts"
import { Bell, L } from "./layout.ts"
import type { Connection, LookAgain, RunnerInit, RunnerLives, Starting } from "./messages.ts"
import { closePort } from "./ports.ts"
import { type Process, Processes } from "./processes.ts"

export interface RunnersOptions {
  readonly kernel: Kernel
  readonly bell: BellOf
  /** Makes the Worker for one program. */
  readonly make: () => Worker
  readonly counted: CountedMemory | undefined
  readonly locks: Locks
  /** The names of the programs' own locks begin with its name. Nobody else has such names. */
  readonly pageLock: KeptLock
  /** A Worker did not find that lock. Before it looked, the page knew of so many changes. Answers whether the page had lost the lock, once it has it again. */
  readonly wasAway: (changes: number) => Promise<boolean>
  /** The whole system has ended. */
  readonly ended: AbortSignal
}
/** The page has a port to its program. */
interface Connected {
  readonly process: Process
  readonly port: MessagePort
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
  /** Whoever waits for its program hears that there is no such Worker. */
  readonly lose: (why: string) => void
  connected?: Connected
}

export class Runners {
  private readonly running = new Map<number, Running>()
  private readonly processes: Processes
  private connections = 0
  constructor(private readonly options: RunnersOptions) {
    this.processes = new Processes(options.kernel, options.ended)
  }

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
      this.running.set(number, { worker, words: new Int32Array(control), uncount, lose })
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
    const { processes } = this
    const running = this.running.get(runner)
    const process = processes.of(pid)
    const parent = processes.of(parentPid).name
    // With `exec` a process has one program after the other, and the page never sees two at once.
    await process.ending
    if (!running || this.running.get(runner) !== running) return
    if (process.isKilled) return
    const { pageLock } = this.options
    const lock = `${pageLock.name}-program-${this.connections++}`
    const ended = new AbortController()
    // The page's end never moves: Firefox loses messages of a port that came from elsewhere.
    const { port1: port, port2 } = new MessageChannelConstructor()
    running.connected = { process, port, lock, ended }
    this.listen(runner, running)
    const kill = (): void => {
      closePort(port)
      this.kill(process)
    }
    let answer: Connection = { port: port2, lock, pageLock: pageLock.name }
    try {
      const names = { pid, parentPid, process: process.name, parent }
      connect({ ...names, port, ended: ended.signal, kill })
    } catch (error) {
      // Nothing comes from a program that never runs, and Firefox keeps an open port for good.
      closePort(port)
      answer = { failed: textOf(error) }
    }
    running.worker.postMessage(answer, "port" in answer ? [answer.port] : [])
  }
  /** Before it takes its port, it says whether it has the same Web Locks as the page. Without them the page could not tell when it is gone. */
  private listen(number: number, running: Running): void {
    const { worker } = running
    const { pageLock } = this.options
    let { changes } = pageLock
    const lookAgain = async (): Promise<void> => {
      if (!(await this.options.wasAway(changes))) return this.refuse(number, running)
      changes = pageLock.changes
      worker.postMessage({ again: true } satisfies LookAgain)
    }
    // Its adapter can send messages of its own while it loads, and its program once the Worker has said that it lives.
    worker.onmessage = ({ data }: MessageEvent<Partial<RunnerLives> | null>) => {
      if (data?.otherLocks) void lookAgain()
      if (data?.lives) worker.onmessage = null
    }
  }
  /** Its program could go on after its end without the page knowing it, so it never begins. */
  private refuse(number: number, running: Running): void {
    // It was ended meanwhile, and its number may belong to another one.
    if (this.running.get(number) !== running) return
    closePort(running.connected!.port)
    this.end(number)
    running.lose("has other Web Locks than the page")
  }
  /** Ends the process, whatever it runs by now. Its Worker goes first, so nothing more can come from there. */
  private kill(process: Process): void {
    for (const [number, { connected }] of this.running) {
      if (connected?.process !== process) continue
      closePort(connected.port)
      this.end(number)
    }
    this.processes.kill(process)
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
  private finish({ process, lock, ended }: Connected): void {
    process.ending = whenReleased(this.options.locks, lock).then(() => ended.abort())
  }
  /** Now and then, see `Processes`. */
  look(): void {
    this.processes.look()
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
