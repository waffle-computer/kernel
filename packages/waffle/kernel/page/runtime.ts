/**
 * The page's part. This file is all that a page loads before anybody wants a program. It makes the shared memories, starts
 * both Workers at once and compiles the shell meanwhile. What the page needs later, to end Workers and to start more of them,
 * is in `care.ts` and comes after the first command.
 */
import { MessageChannelConstructor } from "../../proc/intrinsics/channels.ts"
import type { Spread } from "../worker/options.ts"
import { type Kernel, type KernelLayout, kernelLayout, newMemory } from "../core.ts"
import { takeBack } from "../../store/disk/disk-hold.ts"
import { KeptLock } from "../../store/disk/web-locks.ts"
import { leaveVolume } from "./leave.ts"
import type { Care } from "./care.ts"
import { errorOf, SavesLost } from "./disk-errors.ts"
import { Busy, type Patience } from "./disk-messages.ts"
import type { DiskSetup, FromDisk } from "./start-disk.ts"
import { addMarks, mark, type Mark, marks } from "../worker/marks.ts"
import { tellClock } from "../worker/page-clock.ts"
import type { PackedProgram } from "../worker/programs.ts"
import type { FromWorker, ToWorker, Warmth, WorkerSetup } from "../worker/start-worker.ts"

export interface StartOptions {
  readonly programs: readonly PackedProgram[]
  /** The program that the page compiles at once. */
  readonly shell?: string
  /** Where `worker.js`, `disk.js` and the programs are. */
  readonly base: string
  /** An OPFS file to keep the files in. Without it they are only in memory. */
  readonly volume?: string
  /** Pages of 4 KiB for file contents. */
  readonly pages?: number
  /** Workers that may run programs. */
  readonly workers?: number
  /** Start a second one at once, with these programs compiled by the page. Without it a second one comes when a program needs it. */
  readonly second?: readonly string[]
  readonly spread?: Spread
  readonly checked?: boolean
  /** Start one thing after the other, as `system.ts` does. For comparison. */
  readonly inTurn?: boolean
  /** Do not call the disk Worker back when the page is left. For comparison. */
  readonly stay?: boolean
  /** What to do when the first command is over. */
  readonly warm?: Warmth
  /** How long to wait for whoever has the volume. Without it, as long as a page that is loaded again needs to be gone. */
  readonly patience?: Patience
  /** Hears of what no command can answer with: the disk has lost something that was saved. */
  readonly onError?: (error: Error) => void
}
export interface Result {
  readonly out: string
  readonly err: string
  readonly status: number
}
interface Waiting {
  readonly resolve: (result: Result) => void
  readonly reject: (error: Error) => void
  readonly onText: ((text: string) => void) | undefined
  text: string
}
/** Says that a page has used this volume since the site's data was last cleared. */
const usedKey = (volume: string): string => `led:${volume}`
const RELOAD: Patience = { onBusy: Busy.Error, reloadGraceMs: 5_000, handoffTimeoutMs: 20_000 }
const FIRST = 0
const DASH = "dash"
const loadCare = (): Promise<Pick<typeof import("./care.ts"), "Care">> => import("./care.ts")

export class Runtime {
  readonly at: KernelLayout
  readonly memory: SharedArrayBuffer
  /** The page's own view of the tables. Whoever needs it first makes it, and there is one. */
  kernel: Kernel | undefined
  readonly marks: Mark[] = marks
  readonly run = `start-${Math.random()}`
  disk: Worker | undefined
  private readonly pageLock = new KeptLock(navigator.locks, this.run)
  /** Workers for programs that cannot take any yet. */
  starting = 0
  /** Settled with how long it took, once everything that `warm` asked for is done. */
  readonly warmed: Promise<number>
  private warmedUp!: (ms: number) => void
  private stored: (() => void) | undefined
  private first!: Worker
  /** The other Workers for programs, by number. */
  readonly more = new Map<number, Worker>()
  private readonly modules = new Map<string, Promise<WebAssembly.Module>>()
  private care: Promise<Care | undefined> | undefined
  private hasWarmed = false
  private readonly waiting = new Map<number, Waiting>()
  private readonly answers = new Map<number, (value: unknown) => void>()
  private nextId = 0

  constructor(
    readonly options: StartOptions,
    private readonly load = loadCare,
  ) {
    this.at = kernelLayout({ pages: options.pages })
    this.memory = newMemory(this.at)
    this.warmed = new Promise((resolve) => (this.warmedUp = resolve))
    mark("page: starts the runtime")
    if (options.volume && !options.stay) this.giveUpWhenLeft()
    if (options.inTurn) void this.startInTurn()
    else this.startTogether()
  }
  /** Its tables. `make` is with whoever needs them first, so that a page loads the kernel's code only then. */
  tables(make: () => Kernel): Kernel {
    return (this.kernel ??= make())
  }
  private get shell(): string {
    return this.options.shell ?? DASH
  }
  private startTogether(): void {
    const { volume, second } = this.options
    const doors: MessagePort[] = []
    const door = (): MessagePort => {
      const { port1, port2 } = new MessageChannelConstructor()
      doors.push(port2)
      return port1
    }
    this.first = this.startWorker(FIRST, volume ? door() : "make")
    if (second) this.startMore(door())
    if (volume) this.disk = this.startDisk(volume, doors)
    void this.sendProgram(this.first, this.shell)
    for (const name of second ?? []) void this.sendProgram(this.more.get(FIRST + 1)!, name)
    mark("page: has started everything")
  }
  private async startInTurn(): Promise<void> {
    const { volume } = this.options
    const { port1, port2 } = new MessageChannelConstructor()
    if (volume) {
      this.disk = this.startDisk(volume, [port2])
      await new Promise<void>((resolve) => {
        port1.onmessage = ({ data }: MessageEvent<Mark[]>) => {
          addMarks(data)
          resolve()
        }
      })
    }
    this.first = this.startWorker(FIRST, volume ? "there" : "make")
    await this.sendProgram(this.first, this.shell)
    for (const message of this.late.splice(0)) this.first.postMessage(message)
  }
  private readonly late: ToWorker[] = []
  private send(message: ToWorker, worker = FIRST, passed: Transferable[] = []): void {
    const to = worker === FIRST ? this.first : this.more.get(worker)!
    if (to) to.postMessage(message, passed)
    else this.late.push(message)
  }
  private indexOf(name: string): number {
    return this.options.programs.findIndex(({ id }) => id === name)
  }
  private async compile(name: string): Promise<WebAssembly.Module> {
    const module = await WebAssembly.compileStreaming(fetch(`${this.options.base}${name}.wasm`))
    mark(`page: compiled ${name}`)
    return module
  }
  private async sendProgram(worker: Worker, name: string): Promise<void> {
    if (!this.modules.has(name)) this.modules.set(name, this.compile(name))
    worker.postMessage({
      module: await this.modules.get(name)!,
      program: this.indexOf(name),
    } satisfies ToWorker)
  }
  /** Start one more Worker for programs. */
  startMore(files: MessagePort | "there" = "there"): void {
    const number = this.more.size + 1
    const isSecond = files !== "there"
    this.starting++
    this.more.set(number, this.startWorker(number, files, isSecond ? this.options.second : []))
  }
  private startWorker(
    number: number,
    files: WorkerSetup["files"],
    compiled: readonly string[] = [this.shell],
  ): Worker {
    const {
      options: { programs, base, checked, spread = "busy" as Spread },
      memory,
      at,
    } = this
    const worker = new Worker(`${base}worker.js`, { type: "module" })
    tellClock(worker)
    const setup: WorkerSetup = {
      memory,
      at,
      programs,
      base: new URL(base, location.href).href,
      number,
      pageLock: this.run,
      lockName: `${this.run}-${number}`,
      spread,
      checked,
      expected: compiled.map((name) => this.indexOf(name)),
      files,
    }
    worker.postMessage({ setup } satisfies ToWorker, typeof files === "string" ? [] : [files])
    worker.onmessage = ({ data }: MessageEvent<FromWorker>) => this.receive(data)
    worker.onerror = ({ message }) => this.fail(new Error(`Worker ${number}: ${message}`))
    return worker
  }
  /** Settled when the volume's file is open, which on a first visit is after the shell runs. */
  readonly saves = Promise.withResolvers<void>()
  private isOpen = false
  /** Why there are no files, and so no command can run. */
  private noFiles: Error | undefined
  private giveUpWhenLeft(): void {
    const w = new Int32Array(this.memory, this.at.base * Int32Array.BYTES_PER_ELEMENT)
    addEventListener("pagehide", ({ isTrusted }) => {
      if (isTrusted && this.isOpen) leaveVolume(w)
    })
    // Somebody went back to a page that the browser had kept.
    addEventListener("pageshow", (event) => {
      if (event.isTrusted && (event as PageTransitionEvent).persisted) takeBack(w)
    })
  }
  private startDisk(name: string, ready: MessagePort[]): Worker {
    const {
      options: { programs, base, patience = RELOAD },
      memory,
      at,
      run,
    } = this
    const worker = new Worker(`${base}disk.js`, { type: "module" })
    const setup: DiskSetup = {
      memory,
      at,
      name,
      pageLock: run,
      life: run,
      patience,
      isNew: localStorage.getItem(usedKey(name)) === null,
      programs,
      ready,
    }
    worker.postMessage(setup, ready)
    worker.onmessage = ({ data }: MessageEvent<FromDisk>) => {
      // Also when that failed because the volume was there already. Then the next page opens it as it is.
      localStorage.setItem(usedKey(name), "")
      if ("opened" in data) return this.useDisk(data.lostSince)
      worker.terminate()
      const error = errorOf(data.trouble)
      if (!this.isOpen) this.noFiles = error
      this.fail(error)
    }
    worker.onerror = ({ message }) => this.fail(new Error(`disk Worker: ${message}`))
    return worker
  }
  private useDisk(lostSince: number | undefined): void {
    const { onError = console.error } = this.options
    this.isOpen = true
    this.saves.resolve()
    if (lostSince !== undefined) onError(new SavesLost(lostSince))
  }
  private fail(error: Error): void {
    this.saves.reject(error)
    this.saves.promise.catch(() => {})
    for (const { reject } of this.waiting.values()) reject(error)
    this.waiting.clear()
  }
  private receive(data: FromWorker): void {
    if ("warmed" in data) return this.warmedUp(data.warmed)
    if ("stored" in data) return this.stored?.()
    if ("ready" in data) return void this.starting--
    if (!("id" in data)) return
    const waiting = this.waiting.get(data.id)
    if (!waiting) return
    if ("text" in data) {
      waiting.text += data.text
      waiting.onText?.(waiting.text)
      return
    }
    this.waiting.delete(data.id)
    if ("error" in data) return waiting.reject(new Error(data.error))
    addMarks(data.marks)
    this.takeCare()
    if ("value" in data) return this.answers.get(data.id)!(data.value)
    waiting.resolve({ out: waiting.text, err: data.err, status: data.status })
  }
  private takeCare(): void {
    const { warm } = this.options
    if (warm && !this.hasWarmed) this.send({ warm })
    this.hasWarmed = true
    this.care ??= this.load()
      .then(({ Care }) => new Care(this))
      .catch((error: unknown) => {
        // The next command that is over asks for it again.
        this.care = undefined
        console.error("the page can't start more Workers yet:", error)
        return undefined
      })
  }
  /** Run the shell. `onText` gets everything printed so far, on every change. */
  sh(args: readonly string[], cwd?: string, onText?: (text: string) => void): Promise<Result> {
    if (this.noFiles) return Promise.reject(this.noFiles)
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject, onText, text: "" })
      this.send({ id, args, cwd })
    })
  }
  /** Something that the Worker's entry adds, see `ops` in `worker.ts`. `passed` are the ports in the plan. */
  call<T>(op: string, plan: unknown, worker = FIRST, passed: Transferable[] = []): Promise<T> {
    if (this.noFiles) return Promise.reject(this.noFiles)
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.answers.set(id, resolve as (value: unknown) => void)
      this.waiting.set(id, { resolve: () => {}, reject, onText: undefined, text: "" })
      this.send({ id, op, plan }, worker, passed)
    })
  }
  put(files: readonly { path: string; bytes: Uint8Array }[]): Promise<void> {
    return new Promise((resolve) => {
      this.stored = resolve
      this.send({ put: files })
    })
  }
  async stop(): Promise<void> {
    const care = await this.care
    await care?.stop()
    this.first.terminate()
    for (const worker of this.more.values()) worker.terminate()
    this.disk?.terminate()
    this.pageLock.release()
  }
}
