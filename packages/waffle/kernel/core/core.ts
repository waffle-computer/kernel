/** The Rust module in one Worker or in the page, and the small module beside each program that calls it. */
import type { JobRequest } from "../core-ts/combined/kernel/kernel.ts"
import type { Job } from "../core-ts/combined/kernel/layout.ts"
import type { KernelLayout } from "../core-ts/combined/kernel/memory.ts"
import { NAME_BYTES, type Runs } from "../core-ts/late/commands.ts"
import { sharedNow } from "../core-ts/combined/kernel/clock.ts"
import { ring } from "../lane/layout.ts"
import { TABLES_VERSION } from "../tables-version.ts"
import { AREA } from "./area.ts"
import { Answer, Caller } from "./shared-numbers.ts"
import { addressesOf, areaOf } from "./tables.ts"
import type { Waits } from "./waits.ts"

/** The file that a page loads, which `scripts/build-kernel.ts` makes. */
export const CORE_FILE = "kernel.wasm"
/** Custom sections of that file with the small modules beside programs, because each file that a page asks for delays its start. */
export const BridgeSection = { OWN: "bridge", SHARED: "bridge-shared" } as const
export type BridgeSection = (typeof BridgeSection)[keyof typeof BridgeSection]

/** Compiled once by the page and sent to every Worker, with the memory that has the tables. */
export interface CoreModules {
  readonly kernel: WebAssembly.Module
  readonly bridge: WebAssembly.Module
  /** The same for a program whose threads share its memory: a module has to say which kind it wants. */
  readonly sharedBridge: WebAssembly.Module
  readonly tables: WebAssembly.Memory
}
type Wake = (address: number, count: number, offset: number) => number
interface BridgeExports {
  readonly current: WebAssembly.Global<"i32">
  /** Only beside a program whose threads share its memory. */
  readonly wake?: Wake
}
export type Imports = Record<string, Record<string, WebAssembly.ImportValue>>

/** The part beside one instance of a program. */
export class Beside {
  /** Wakes threads of the program that wait for a word of its memory. A Wasm function, for the program's own table. */
  readonly wake: Wake | undefined
  private readonly current: WebAssembly.Global<"i32">
  constructor(
    exports: BridgeExports,
    private readonly core: RustCore,
  ) {
    this.current = exports.current
    this.wake = exports.wake
  }
  /** From now on this process calls. Nothing that a program can reach sets it. */
  enter(slot: number): void {
    this.current.value = this.core.caller(slot)
  }
}
/** A call that the part beside programs offers. It exports it as `MODULE.NAME`, by the names of the import that it stands in for. */
interface Offered {
  readonly whole: string
  readonly module: string
  readonly name: string
}
export function offeredBy(bridge: WebAssembly.Module): readonly Offered[] {
  const functions = WebAssembly.Module.exports(bridge).filter(
    ({ kind, name }) => kind === "function" && name.includes("."),
  )
  return functions.map(({ name: whole }) => {
    const dot = whole.indexOf(".")
    return { whole, module: whole.slice(0, dot), name: whole.slice(dot + 1) }
  })
}
const missing = (): never => {
  throw new Error("the program does not import this")
}

/** What the module needs from the Worker around it. It calls none of this while it has the lock. */
export interface Around {
  readonly at: KernelLayout
  readonly worker: number
  /** A process of this Worker may go on. */
  readonly onWake?: ((slot: number) => void) | undefined
  /** What the Worker for programs without the tables sleeps on, in a system that has one. */
  readonly bell?: { readonly words: Int32Array } | undefined
  /** The page has left something for whoever has the lock next. */
  readonly mutex: { readonly onDropped?: (() => void) | undefined; readonly holder?: number }
  /**
   * Waits until the lock is free, undoes what an earlier call of this Worker left half done, and throws in a Worker that was told
   * to stop. Whoever calls it takes the lock by itself then.
   */
  awaitLock(): void
}
/** The words of a job: its kind, program, block, value, bytes, arena and from. */
type JobWords = [number, number, number, number, number, number, number]
const wordsOf = (job: JobRequest): JobWords => [
  job.kind,
  job.module,
  job.block,
  job.value,
  job.bytes,
  job.arena,
  job.from,
]
/** What the module offers that takes no lock, so it always has an answer. */
interface AtOnce {
  version(): number
  file_over(caller: number): void
}
/** What the module offers to the Worker around it. */
export interface KernelExports {
  fork(caller: number, now: number): number
  end(caller: number, status: number, now: number): number
  forget_child(caller: number): number
  spawn_thread(caller: number, program: number, argument: number, now: number): number
  hold_threads(caller: number): number
  release_threads(caller: number): number
  send_job(caller: number, to: number, now: number, ...job: JobWords): number
  next_job(caller: number, mayQueue: number, now: number): number
  finish_job(caller: number): number
  add_program(caller: number, program: number, kind: number): number
  reserve(caller: number, bytes: number): number
  release_blocks(caller: number, first: number, bytes: number): number
  prepare_exec(caller: number): number
  replace(caller: number, only: number, ...more: [...JobWords, number, number]): number
  runs(caller: number, pathBytes: number, argumentBytes: number): number
  release_memory(caller: number): number
  take_memory(caller: number, preferred: number): number
  add_memory(caller: number, maximum: number): number
  learn_memory(caller: number, memory: number): number
  pass_memory(caller: number, to: number): number
}

export class RustCore {
  /** What the module offers. Programs reach only what the part beside them passes on. */
  readonly kernel: WebAssembly.Exports
  readonly worker: number
  private readonly offered: Readonly<Record<BridgeSection, readonly Offered[]>>
  /** Where this Worker's calls put bytes on their way between a program and the tables. */
  private readonly stage: Uint8Array
  /** How many more calls the programs of this Worker may make before one looks at the clock. */
  private budget: WebAssembly.Global | undefined
  /** `sim` is what the build for tests imports too. */
  constructor(
    readonly modules: CoreModules,
    public around: Around,
    sim: Imports = {},
  ) {
    const { at, worker } = around
    this.worker = worker
    this.offered = {
      [BridgeSection.OWN]: offeredBy(modules.bridge),
      [BridgeSection.SHARED]: offeredBy(modules.sharedBridge),
    }
    // An earlier Worker with this number may have been ended while it wrote down a path.
    const area = areaOf(modules.tables, at, worker).fill(0)
    this.stage = area.subarray(AREA.STAGE, AREA.STAGE + AREA.STAGE_BYTES)
    const host = {
      now: () => this.now(),
      moment: () => this.moment(),
      woken: (slot: number) => this.woken(slot),
      ring: () => this.ring(),
      notes: () => this.notes(),
      spend: (calls: number) => this.spend(calls),
    }
    this.kernel = new WebAssembly.Instance(modules.kernel, {
      kernel: { memory: modules.tables },
      at: addressesOf(modules.tables, at),
      host,
      ...sim,
    }).exports
    // One from another build, such as an old one in a cache, would write into the wrong words.
    if (this.atOnce.version() !== TABLES_VERSION)
      throw new Error("the kernel's module was built for other tables")
  }
  protected now(): number {
    return Date.now()
  }
  /** On the clock of the times in the tables, which nobody sets. Those of files are on the other one. */
  protected moment(): number {
    return sharedNow()
  }
  protected woken(slot: number): void {
    this.around.onWake?.(slot)
  }
  protected ring(): void {
    const { bell } = this.around
    if (bell) ring(bell.words)
  }
  protected notes(): void {
    this.around.mutex.onDropped?.()
  }
  /** A call has done the work of so many more. */
  private spend(calls: number): void {
    if (this.budget) this.budget.value -= calls
  }
  private get atOnce(): AtOnce {
    return this.kernel as unknown as AtOnce
  }
  private get calls(): KernelExports {
    return this.kernel as unknown as KernelExports
  }
  caller(slot: number): number {
    return slot | (this.worker << Caller.SLOT_BITS)
  }
  /** Makes a call again until it has got the lock. `undefined` when TypeScript has to do it, with nothing changed. */
  protected call<Name extends keyof KernelExports>(
    name: Name,
    ...given: Parameters<KernelExports[Name]>
  ): number | undefined {
    const call: (...given: number[]) => number = this.calls[name]
    for (;;) {
      const answer = call(...given)
      if (answer === Answer.NOT_HERE) return undefined
      if (answer !== Answer.BUSY) return answer
      this.around.awaitLock()
    }
  }
  /** The child's row or a negative errno, or `undefined` when TypeScript has to do it. */
  fork(slot: number): number | undefined {
    return this.call("fork", this.caller(slot), sharedNow())
  }
  /** Whether the process goes on with another program that nobody is there to start, or `undefined` when TypeScript has to do it. */
  end(slot: number, status: number): boolean | undefined {
    const answer = this.call("end", this.caller(slot), status, sharedNow())
    return answer === undefined ? undefined : answer !== 0
  }
  /** `undefined` when TypeScript has to do it. */
  prepareExec(slot: number): true | undefined {
    return this.call("prepare_exec", this.caller(slot)) === undefined ? undefined : true
  }

  /** A call that is all in Rust. */
  private ask<Name extends keyof KernelExports>(
    name: Name,
    ...given: Parameters<KernelExports[Name]>
  ): number {
    const answer = this.call(name, ...given)
    if (answer === undefined) throw new Error(`the kernel's module does not do this: ${name}`)
    return answer
  }
  /** The same for one that has nothing to say. */
  private do<Name extends keyof KernelExports>(
    name: Name,
    ...given: Parameters<KernelExports[Name]>
  ): true {
    this.ask(name, ...given)
    return true
  }
  forgetChild(slot: number): true {
    return this.do("forget_child", this.caller(slot))
  }
  /** Another thread for the process of `slot`. Answers its number or a negative errno. */
  spawnThread(slot: number, program: number, argument: number): number {
    return this.ask("spawn_thread", this.caller(slot), program, argument, sharedNow())
  }
  holdThreads(slot: number): boolean {
    return this.ask("hold_threads", this.caller(slot)) !== 0
  }
  releaseThreads(slot: number): true {
    return this.do("release_threads", this.caller(slot))
  }
  /** Gives the process to the Worker `to`, or as `JobFor` says. Answers whether it goes. */
  sendJob(slot: number, to: number, job: JobRequest): boolean {
    return this.ask("send_job", this.caller(slot), to, sharedNow(), ...wordsOf(job)) !== 0
  }
  /** The row of a process that this Worker shall go on with, or -1. */
  nextJob(mayQueue: boolean): number {
    return this.ask("next_job", this.caller(0), Number(mayQueue), sharedNow()) - 1
  }
  finishJob(slot: number): true {
    return this.do("finish_job", this.caller(slot))
  }
  addProgram(program: number, kind: Job): true {
    return this.do("add_program", this.caller(0), program, kind)
  }
  /** The first of the blocks that hold so many bytes, or -1. */
  reserve(slot: number, bytes: number): number {
    return this.ask("reserve", this.caller(slot), bytes) - 1
  }
  releaseBlocks(first: number, bytes: number): true {
    return this.do("release_blocks", this.caller(0), first, bytes)
  }
  /** The process goes on with another program when all of its threads have left this one, in the Worker `only` or with -1 in any. */
  replace(slot: number, only: number, job: JobRequest, runs: Runs): true {
    return this.do("replace", this.caller(slot), only, ...wordsOf(job), ...this.stageName(runs))
  }
  runs(slot: number, runs: Runs): true {
    return this.do("runs", this.caller(slot), ...this.stageName(runs))
  }
  /** Puts them where the module takes them from, and tells how long the path is and how long the arguments. */
  private stageName({ name, path, args }: Runs): [number, number] {
    const { stage } = this
    const last = name.slice(name.lastIndexOf("/") + 1)
    for (let i = 0; i <= NAME_BYTES; i++)
      stage[i] = i < NAME_BYTES && i < last.length ? last.charCodeAt(i) : 0
    const from = NAME_BYTES + 1
    const pathBytes = Math.min(path.length, AREA.PATH_BYTES)
    for (let i = 0; i < pathBytes; i++) stage[from + i] = path.charCodeAt(i)
    // `/proc` keeps less of them than there is room for here.
    const some = args.subarray(0, stage.length - from - pathBytes)
    stage.set(some, from + pathBytes)
    return [pathBytes, some.length]
  }
  releaseMemory(slot: number): true {
    return this.do("release_memory", this.caller(slot))
  }
  /** A free memory of those that this Worker has, if possible one with its bit in `preferred`, or -1. */
  takeMemory(slot: number, preferred: number): number {
    return this.ask("take_memory", this.caller(slot), preferred) - 1
  }
  /** The number of a memory that this Worker has made for the process, or -1 when there are too many. */
  addMemory(slot: number, maximum: number): number {
    return this.ask("add_memory", this.caller(slot), maximum) - 1
  }
  learnMemory(memory: number): true {
    return this.do("learn_memory", this.caller(0), memory)
  }
  passMemory(from: number, to: number): true {
    return this.do("pass_memory", this.caller(from), to)
  }
  /** A call of this process that has waited for the disk is over, so what the disk has answered is of no use any more. */
  fileOver(slot: number): void {
    this.atOnce.file_over(this.caller(slot))
  }
  /**
   * Copies between the stage and a program's memory, for calls that move much. Nobody has the lock then. The part beside the
   * program has looked that the bytes are in the memory, and the stage ends where it ends.
   */
  private copies(memory: WebAssembly.Memory): Imports[string] {
    const { stage } = this
    let program = new Uint8Array(memory.buffer)
    // A memory that has grown has another buffer. The old one is empty then, or when threads share it, shorter.
    const bytesAt = (at: number, bytes: number): Uint8Array => {
      const from = at >>> 0
      if (from + bytes > program.length) program = new Uint8Array(memory.buffer)
      return program.subarray(from, from + bytes)
    }
    const fill = (from: number, offset: number, bytes: number): void =>
      stage.set(bytesAt(from, bytes), offset)
    const empty = (offset: number, to: number, bytes: number): void =>
      bytesAt(to, bytes).set(stage.subarray(offset, offset + bytes))
    return { fill: fill as WebAssembly.ImportValue, empty: empty as WebAssembly.ImportValue }
  }
  /** What the part beside a program imports for a test. */
  protected test(_memory: WebAssembly.Memory): Imports {
    return {}
  }
  /**
   * Put the fast calls into the imports of a program with this memory. The ones that were there take over when a call cannot be
   * fast, and when `budget` says that it is time to look at the clock. `waits` is how the program waits.
   */
  beside(
    memory: WebAssembly.Memory,
    imports: WebAssembly.Imports,
    budget: WebAssembly.Global,
    waits: Waits,
  ): Beside {
    this.budget = budget
    const own = imports as Imports
    const isShared = memory.buffer instanceof SharedArrayBuffer
    const offered = this.offered[isShared ? BridgeSection.SHARED : BridgeSection.OWN]
    const wanted = offered.map(({ whole, module, name }) => ({
      whole,
      from: own[module],
      name,
    }))
    const slow = Object.fromEntries(
      wanted.map(({ whole, from, name }) => [whole, from?.[name] ?? missing]),
    )
    const { exports } = new WebAssembly.Instance(
      isShared ? this.modules.sharedBridge : this.modules.bridge,
      {
        program: { memory },
        kernel: this.kernel,
        stage: this.copies(memory),
        host: waits,
        slow,
        turns: { budget },
        ...this.test(memory),
      },
    )
    for (const { whole, from, name } of wanted) if (from?.[name]) from[name] = exports[whole]!
    return new Beside(exports as unknown as BridgeExports, this)
  }
}
