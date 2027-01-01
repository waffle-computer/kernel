/** The page's side of the lanes: it starts and ends Workers for programs that run JavaScript in their realm. */
import type { PageOwner } from "../core/page-in-rust.ts"
import { createModuleWorker, type WorkerSource } from "../../browser/worker/source.ts"
import { MessageChannelConstructor } from "../../proc/intrinsics/channels.ts"
import { type KeptLock, type Locks, whenReleased } from "../../store/disk/web-locks.ts"
import { unlessAborted } from "../late/aborts.ts"
import type { BellOf } from "../tables/process.ts"
import type { CountedMemory } from "./memory/counted-memory.ts"
import { excuse, NeedsReload, OtherBuild } from "./needs-reload.ts"
import { TABLES_VERSION } from "../tables-version.ts"
import { type StartLimit, within } from "./start-limit.ts"
import type { AdapterOptions } from "./types/programs.ts"
import { tellClock } from "../worker/page-clock.ts"
import { textOf } from "../lane/adapters.ts"
import { reasonOf } from "../worker/script/error.ts"
import { Bell, L, Reply, Turn } from "../lane/layout.ts"
import type {
  Connection,
  LookAgain,
  RunnerInit,
  RunnerLives,
  RunnerLost,
  RunnerSetup,
  Starting,
} from "../lane/messages.ts"
import { closePort } from "../lane/ports.ts"
import { type Process, Processes } from "../lane/processes.ts"

/** The page has a port to its program. */
interface Connected {
  readonly process: Process
  readonly port: MessagePort
  readonly ended: AbortController
}
interface Running {
  readonly worker: Worker
  /** The words of its lane, for its end and for a report. */
  readonly words: Int32Array
  /** Its Web Lock, which it has for as long as it lives. */
  readonly lockName: string
  /** Its lane is not counted any more. */
  readonly uncount: (() => void) | undefined
  /** Until it has said that it lives, or has ended. */
  readonly settled: Promise<void>
  readonly settle: () => void
  /** It could take a program, and perhaps has. */
  hasLived: boolean
  connected?: Connected
}
export interface RunnersOptions {
  readonly kernel: PageOwner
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
  private readonly processes: Processes
  private started = 0
  /** Those in a row that have said nothing. */
  private silent = 0
  private needsReload = false
  constructor(private readonly options: RunnersOptions) {
    this.processes = new Processes(options.kernel, options.ended)
  }

  /** `onLost`: there is no such Worker, it had an error before it could take a program, or it has ended by itself. */
  start(number: number, init: RunnerInit, onLost: (lost: RunnerLost) => void): void {
    let running: Running | undefined
    const drop = (tell: () => void): void => {
      // It was ended meanwhile, and its number may belong to another one.
      if (running && this.running.get(number) !== running) return
      tell()
      this.end(number)
      onLost({ lost: number, hasLived: running?.hasLived ?? false })
    }
    const lose = (why: string): void => drop(() => console.error(`runner ${number}: ${why}`))
    const { source, counted, pageLock, onError } = this.options
    /** The browser can't make one. That isn't the program's fault, so the app hears why. */
    const fail = (why: string): void =>
      drop(() => onError(new Error(`the Worker for a program with an adapter: ${why}`)))
    if (this.needsReload) return lose("the page needs a reload first")
    const { changes } = pageLock
    const { control, window } = init.lane
    let uncount: (() => void) | undefined
    try {
      uncount = counted?.add(control.byteLength + window.byteLength)
      const worker = createModuleWorker(source)
      const lockName = `${pageLock.name}-lane-${this.started++}`
      const { promise: settled, resolve: settle } = Promise.withResolvers<void>()
      const words = new Int32Array(control)
      const begun: Running = {
        worker,
        words,
        lockName,
        uncount,
        settled,
        settle,
        hasLived: false,
      }
      running = begun
      this.running.set(number, begun)
      tellClock(worker)
      worker.onerror = (event) => {
        // A program goes on after an error that nobody has caught, like any page.
        if (begun.hasLived) console.error(`runner ${number}: ${event.message}`)
        else fail(reasonOf(source, event))
      }
      const setup: RunnerSetup = {
        ...init,
        version: TABLES_VERSION,
        lockName,
        pageLock: pageLock.name,
      }
      worker.postMessage(setup, [init.port])
      void this.watch(begun, changes, lose)
    } catch (error) {
      // Without a Worker there is none to end.
      if (!running) uncount?.()
      fail(String(error))
    }
  }
  /** Hears whether it lives, and then when it doesn't any more. `changes`: so many the page's lock had before it was started. */
  private async watch(
    running: Running,
    changes: number,
    lose: (why: string) => void,
  ): Promise<void> {
    try {
      await this.hearFirst(running, changes)
    } catch (error) {
      // `stop` ends this one with the others.
      if (this.options.ended.aborted) return
      if (error instanceof NeedsReload) this.needReload(error)
      else this.silent++
      return lose((error as Error).message)
    }
    if (!running.hasLived) return
    const { locks, ended } = this.options
    // It fails only when nobody wants to know any more.
    whenReleased(locks, running.lockName, ended).then(
      () => lose("has ended by itself"),
      () => {},
    )
  }
  /**
   * Until it lives or is ended from here. The browser may end a Worker without a word before it has its lock, and one that is only
   * slow must not begin later. The page can lose its own lock for a moment, and then the Worker has to look again.
   */
  private async hearFirst(running: Running, changesBefore: number): Promise<void> {
    const { worker, settled, settle } = running
    const { pageLock, startLimit, ended } = this.options
    let changes = changesBefore
    for (;;) {
      const word = Promise.race([wordOf(worker), settled])
      const said = await within(word, "it", { ...startLimit, failures: this.silent })
      if (!said) return
      this.silent = 0
      if ("lives" in said) {
        running.hasLived = true
        return settle()
      }
      if ("otherBuild" in said) throw new OtherBuild("the Worker for one program")
      // The browser may never answer, and whoever waits here keeps the whole system.
      await unlessAborted(excuse(pageLock, changes), ended)
      changes = pageLock.changes
      worker.postMessage({ again: true } satisfies LookAgain)
    }
  }
  /** Its Workers have other Web Locks, so the page could not tell whether they live, or other tables. */
  private needReload(error: NeedsReload): void {
    if (!this.needsReload) this.options.onNeedsReload(error)
    this.needsReload = true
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
    if (!(await this.hasEnded(process))) return
    // Whoever gets something shared over the port has to be known to the page by its lock before that.
    await running?.settled
    if (!running || this.running.get(runner) !== running) return
    if (process.isKilled) return
    const ended = new AbortController()
    // The page's end never moves: Firefox loses messages of a port that came from elsewhere.
    const { port1: port, port2 } = new MessageChannelConstructor()
    running.connected = { process, port, ended }
    const kill = (): void => {
      closePort(port)
      this.kill(process)
    }
    let answer: Connection = { port: port2 }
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
  /** False when the whole system ends first. The browser may never say that the Worker of the program before is gone. */
  private async hasEnded({ ending }: Process): Promise<boolean> {
    const { ended } = this.options
    try {
      if (ending) await unlessAborted(ending, ended)
      return !ended.aborted
    } catch (error) {
      if (ended.aborted) return false
      throw error
    }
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
   * the browser may keep the Worker for a moment longer, and in WebKit for good.
   */
  end(number: number): void {
    const running = this.running.get(number)
    if (!running) return
    const { worker, words, settle, uncount } = running
    this.running.delete(number)
    settle()
    worker.terminate()
    uncount?.()
    // WebKit keeps a Worker that sleeps, and perhaps nobody answers its call any more.
    words[L.Reply] = Reply.Gone
    Atomics.store(words, L.Turn, Turn.Program)
    Atomics.notify(words, L.Turn)
    this.finish(running)
  }
  /** Chromium lets a script that computes go on for two seconds after `terminate`. Only the lock tells when it is gone. */
  private finish({ connected, lockName }: Running): void {
    if (!connected) return
    const { process, ended } = connected
    process.ending = whenReleased(this.options.locks, lockName).then(() => ended.abort())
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
    return lines.concat(`bell: rings ${this.options.bell.words[Bell.Rings]}`)
  }
  stop(): void {
    for (const number of Array.from(this.running.keys())) this.end(number)
  }
}
/** The next message. Until a Worker has said that it lives, all are its own. After that its program can send others, and nobody listens. */
function wordOf(worker: Worker): Promise<RunnerLives> {
  return new Promise((resolve) => {
    worker.onmessage = ({ data }: MessageEvent<RunnerLives>) => {
      worker.onmessage = null
      resolve(data)
    }
  })
}
