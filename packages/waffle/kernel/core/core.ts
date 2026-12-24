/** The Rust module in one Worker, and the small module beside each program that calls it. */
import { HOME } from "../core-ts/combined/kernel/layout.ts"
import type { KernelLayout } from "../core-ts/combined/kernel/memory.ts"
import { sharedNow } from "../core-ts/combined/kernel/clock.ts"
import { Errno } from "../core-ts/files/src/store.ts"
import type { Question } from "../core-ts/late/questions.ts"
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
interface BridgeExports {
  readonly current: WebAssembly.Global<"i32">
}
export type Imports = Record<string, Record<string, WebAssembly.ImportValue>>

/** The part beside one instance of a program. */
export class Beside {
  constructor(
    private readonly current: WebAssembly.Global<"i32">,
    private readonly core: RustCore,
  ) {}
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
function offeredBy(bridge: WebAssembly.Module): readonly Offered[] {
  const functions = WebAssembly.Module.exports(bridge).filter(({ kind }) => kind === "function")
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
interface KernelExports {
  fork(caller: number, now: number): number
  end(caller: number, status: number): number
  version(): number
  mount(caller: number, mode: number, pages: number, bytes: number): number
  unmount(caller: number, bytes: number): number
  sweep(caller: number, from: number): number
}

export class RustCore {
  /** What the module offers. Programs reach only what the part beside them passes on. */
  readonly kernel: WebAssembly.Exports
  readonly worker: number
  private readonly offered: readonly Offered[]
  /** Where this Worker's calls put bytes on their way between a program and the tables. */
  private readonly stage: Uint8Array
  /** How many more calls the programs of this Worker may make before one looks at the clock. */
  private budget: WebAssembly.Global | undefined
  /** `sim` is what the build for tests imports too. */
  constructor(
    private readonly modules: CoreModules,
    public around: Around,
    sim: Imports = {},
  ) {
    const { at, worker } = around
    this.worker = worker
    this.offered = offeredBy(modules.bridge)
    // An earlier Worker with this number may have been ended while it wrote down a path.
    const area = areaOf(modules.tables, at, worker).fill(0)
    this.stage = area.subarray(AREA.STAGE, AREA.STAGE + AREA.STAGE_BYTES)
    const host = {
      now: () => this.now(),
      moment: () => this.moment(),
      woken: (slot: number) => this.woken(slot),
      ring: () => this.ring(),
      notes: () => this.notes(),
      measure: (slot: number) => this.measure(slot),
      ask: (
        slot: number,
        number: number,
        ino: number,
        what: number,
        text: number,
        length: number,
      ) => this.ask({ slot, number, ino, what, name: this.textAt(text, length) }),
      spend: (calls: number) => this.spend(calls),
    }
    this.kernel = new WebAssembly.Instance(modules.kernel, {
      kernel: { memory: modules.tables },
      at: addressesOf(modules.tables, at),
      host,
      ...sim,
    }).exports
    // One from another build, such as an old one in a cache, would write into the wrong words.
    if (this.calls.version() !== TABLES_VERSION)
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
  /** Notes in the tables how long a thread of this Worker has run until now, and how large its memory is. The host knows that. */
  onMeasure: ((slot: number) => void) | undefined
  protected measure(slot: number): void {
    this.onMeasure?.(slot)
  }
  /** Tells the page that a process wants a name. Without this, nobody brings any. */
  onAsk: ((question: Question) => void) | undefined
  /** 1 when somebody has heard the question. */
  protected ask(question: Question): number {
    this.onAsk?.(question)
    return this.onAsk ? 1 : 0
  }
  /** A name as a string with a character per byte. */
  private textAt(from: number, length: number): string {
    return String.fromCharCode(...new Uint8Array(this.modules.tables.buffer, from, length))
  }
  /** A call has done the work of so many more. */
  private spend(calls: number): void {
    if (this.budget) this.budget.value -= calls
  }
  private get calls(): KernelExports {
    return this.kernel as unknown as KernelExports
  }
  caller(slot: number): number {
    return slot | (this.worker << Caller.SLOT_BITS)
  }
  /** Makes a call again until it has got the lock. `undefined` when TypeScript has to do it, with nothing changed. */
  private onceFree(call: () => number): number | undefined {
    for (;;) {
      const answer = call()
      // Nobody waits here for a name that the page has yet to bring.
      if (answer === Answer.NOT_HERE || answer === Answer.FROM_PAGE) return undefined
      if (answer !== Answer.BUSY) return answer
      this.around.awaitLock()
    }
  }
  /** The child's row or a negative errno, or `undefined` when TypeScript has to do it. */
  fork(caller: number): number | undefined {
    return this.onceFree(() => this.calls.fork(this.caller(caller), sharedNow()))
  }
  /** False when TypeScript has to do it. */
  end(slot: number, status: number): boolean {
    return this.onceFree(() => this.calls.end(this.caller(slot), status)) !== undefined
  }
  /**
   * Mounts an empty volume on a directory: its number or a negative errno. As the two below, `undefined` when TypeScript has to do
   * it. `mode` can have `ModeFlag.NAMES_COMPUTED`, and `pages` is how many its files may fill.
   */
  mount(path: string, mode: number, pages: number): number | undefined {
    return this.withPath(path, (bytes) => this.calls.mount(this.caller(HOME), mode, pages, bytes))
  }
  /** Takes the volume away that is mounted there: 0 or a negative errno. */
  unmount(path: string): number | undefined {
    return this.withPath(path, (bytes) => this.calls.unmount(this.caller(HOME), bytes))
  }
  /** Frees what was in volumes that are gone, one name after the other. */
  sweep(): number | undefined {
    let next: number | undefined = 0
    do next = this.onceFree(() => this.calls.sweep(this.caller(HOME), next!))
    while (next)
    return next
  }
  private withPath(path: string, call: (bytes: number) => number): number | undefined {
    if (path.length === 0) return -Errno.NOENT
    if (path.length > AREA.LONGEST_PATH) return -Errno.NAMETOOLONG
    return this.onceFree(() => {
      for (let at = 0; at < path.length; at++) this.stage[at] = path.charCodeAt(at)
      return call(path.length)
    })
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
    const wanted = this.offered.map(({ whole, module, name }) => ({
      whole,
      from: own[module],
      name,
    }))
    const slow = Object.fromEntries(
      wanted.map(({ whole, from, name }) => [whole, from?.[name] ?? missing]),
    )
    const isShared = memory.buffer instanceof SharedArrayBuffer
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
    const { current } = exports as unknown as BridgeExports
    return new Beside(current, this)
  }
}
