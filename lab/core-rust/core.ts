/** The Rust module in one Worker, and the small module beside each program that calls it. */
import type { KernelLayout } from "../combined/kernel/memory.ts"
import { addressesOf, areaOf } from "./tables.ts"

/** Who answers the five calls, beside TypeScript. `CHECKED` is the same module with a call to JavaScript before every store and atomic access, see `checked.ts`. */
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
  wasi_snapshot_preview1: ["path_open", "fd_close"],
  runtime_fs: ["path_open_mode", "path_filestat_ext"],
  runtime_proc: ["dup", "fd_dup", "signal_mask"],
}
const missing = (): never => {
  throw new Error("the program does not import this")
}

export class RustCore {
  private readonly kernel: WebAssembly.Exports
  /** `sim` is what the build for tests imports too. */
  constructor(private readonly modules: CoreModules, at: KernelLayout, private readonly worker: number, sim: Imports = {}) {
    // An earlier Worker with this number may have been ended while it wrote down a path.
    areaOf(modules.tables, at, worker).fill(0)
    const now = (): number => Date.now()
    this.kernel = new WebAssembly.Instance(modules.kernel, { kernel: { memory: modules.tables }, at: addressesOf(modules.tables, at), host: { now }, ...sim }).exports
  }
  /** What the part beside a program imports for a test. */
  protected test(_memory: WebAssembly.Memory): Imports {
    return {}
  }
  /**
   * Put the fast calls into the imports of a program with this memory. The ones that were there take over when a call cannot be
   * fast, and when `budget` says that it is time to look at the clock.
   */
  beside(memory: WebAssembly.Memory, imports: WebAssembly.Imports, budget: WebAssembly.Global): Beside {
    const own = imports as Imports
    const wanted = Object.entries(CALLS).flatMap(([module, names]) => names.map((name) => ({ from: own[module], name })))
    const slow: Record<string, WebAssembly.ImportValue> = {}
    for (const { from, name } of wanted) slow[name] = from?.[name] ?? missing
    const isShared = memory.buffer instanceof SharedArrayBuffer
    const { exports } = new WebAssembly.Instance(isShared ? this.modules.sharedBridge : this.modules.bridge, { program: { memory }, kernel: this.kernel, slow, turns: { budget }, ...this.test(memory) })
    for (const { from, name } of wanted) if (from?.[name]) from[name] = exports[name]!
    const { current } = exports as unknown as BridgeExports
    return new Beside(current, this.worker)
  }
}
