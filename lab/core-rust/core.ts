/** The Rust module in one Worker, and the small module beside each program that calls it. */
import type { KernelLayout } from "../combined/kernel/memory.ts"
import { addressesOf, areaOf } from "./tables.ts"
import type { Waits } from "./waits.ts"

/** Who answers the calls that programs make most, beside TypeScript. `CHECKED` is the same module with a call to JavaScript before every store and atomic access, see `checked.ts`. */
export const Core = { RUST: "rust", CHECKED: "rust-checked" } as const
export type Core = (typeof Core)[keyof typeof Core]
/** The directory of a build below `out/`. */
export const buildOf = (core: Core): string => (core === Core.CHECKED ? "checked" : "plain")

/** The files of a build. */
export const MODULES = ["kernel", "bridge", "bridge-shared"] as const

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
  constructor(private readonly current: WebAssembly.Global<"i32">, private readonly worker: number) {}
  /** From now on this process calls. Nothing that a program can reach sets it. */
  enter(slot: number): void {
    this.current.value = slot | (this.worker << WORKER_SHIFT)
  }
}
const WORKER_SHIFT = 16
/** What programs import, by module, and what the part beside them answers. */
const CALLS: Readonly<Record<string, readonly string[]>> = {
  wasi_snapshot_preview1: ["path_open", "fd_close", "fd_read", "fd_write"],
  runtime_fs: ["path_open_mode", "path_filestat_ext"],
  runtime_proc: ["dup", "fd_dup", "signal_mask", "pipe2", "waitid"],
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
  /** The page has left something for whoever has the lock next. */
  readonly mutex: { readonly onDropped?: (() => void) | undefined; readonly holder?: number }
}
interface KernelExports {
  fork(caller: number, now: number): number
  end(caller: number, status: number): number
}
/** What the module answers when TypeScript has to do it, with nothing changed. */
export const NOT_HERE = -(2 ** 31)

export class RustCore {
  /** What the module offers. Programs reach only what the part beside them passes on. */
  readonly kernel: WebAssembly.Exports
  readonly worker: number
  /** `sim` is what the build for tests imports too. */
  constructor(private readonly modules: CoreModules, public around: Around, sim: Imports = {}) {
    const { at, worker } = around
    this.worker = worker
    // An earlier Worker with this number may have been ended while it wrote down a path.
    areaOf(modules.tables, at, worker).fill(0)
    const host = { now: () => this.now(), woken: (slot: number) => this.woken(slot), notes: () => this.notes() }
    this.kernel = new WebAssembly.Instance(modules.kernel, { kernel: { memory: modules.tables }, at: addressesOf(modules.tables, at), host, ...sim }).exports
  }
  protected now(): number {
    return Date.now()
  }
  protected woken(slot: number): void {
    this.around.onWake?.(slot)
  }
  protected notes(): void {
    this.around.mutex.onDropped?.()
  }
  private get calls(): KernelExports {
    return this.kernel as unknown as KernelExports
  }
  caller(slot: number): number {
    return slot | (this.worker << WORKER_SHIFT)
  }
  /** The child's row or a negative errno, or `undefined` when TypeScript has to do it. */
  fork(caller: number): number | undefined {
    const slot = this.calls.fork(this.caller(caller), performance.timeOrigin + performance.now())
    return slot === NOT_HERE ? undefined : slot
  }
  /** False when TypeScript has to do it. */
  end(slot: number, status: number): boolean {
    return this.calls.end(this.caller(slot), status) !== NOT_HERE
  }
  /** What the part beside a program imports for a test. */
  protected test(_memory: WebAssembly.Memory): Imports {
    return {}
  }
  /**
   * Put the fast calls into the imports of a program with this memory. The ones that were there take over when a call cannot be
   * fast, and when `budget` says that it is time to look at the clock. `waits` is how the program waits.
   */
  beside(memory: WebAssembly.Memory, imports: WebAssembly.Imports, budget: WebAssembly.Global, waits: Waits): Beside {
    const own = imports as Imports
    const wanted = Object.entries(CALLS).flatMap(([module, names]) => names.map((name) => ({ from: own[module], name })))
    const slow: Record<string, WebAssembly.ImportValue> = { ...waits }
    for (const { from, name } of wanted) slow[name] = from?.[name] ?? missing
    const isShared = memory.buffer instanceof SharedArrayBuffer
    const { exports } = new WebAssembly.Instance(isShared ? this.modules.sharedBridge : this.modules.bridge, { program: { memory }, kernel: this.kernel, slow, turns: { budget }, ...this.test(memory) })
    for (const { from, name } of wanted) if (from?.[name]) from[name] = exports[name]!
    const { current } = exports as unknown as BridgeExports
    return new Beside(current, this.worker)
  }
}
