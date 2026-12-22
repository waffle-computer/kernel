/** The Rust module in one Worker, and the small module beside each program that calls it. */
import type { Turns } from "../abi/placement.ts"
import { raise } from "../abi/trap.ts"
import { AREAS_START } from "../combined/kernel/memory.ts"
import { AREA } from "./area.ts"
import { type Sim, transparent } from "./sim.ts"

/** Who answers the five calls. `CHECKED` is the same module with a call to JavaScript before every store and atomic access. */
export const Core = { RUST: "rust", CHECKED: "rust-checked" } as const
export type Core = (typeof Core)[keyof typeof Core]
/** The directory of a build below `out/`. */
export const buildOf = (core: Core): string => (core === Core.CHECKED ? "checked" : "plain")

/** The files of a build. */
export const MODULES = ["kernel", "bridge"] as const

/** Compiled once by the page and sent to every Worker, with the memory that has the tables. */
export interface CoreModules {
  readonly kernel: WebAssembly.Module
  readonly bridge: WebAssembly.Module
  readonly tables: WebAssembly.Memory
}
interface BridgeExports {
  readonly current: WebAssembly.Global<"i32">
}
type Imports = Record<string, Record<string, WebAssembly.ImportValue>>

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
  wasi_snapshot_preview1: ["path_open", "fd_close", "path_filestat_get"],
  runtime_fs: ["path_open_mode", "path_filestat_ext"],
  runtime_proc: ["dup", "fd_dup", "signal_mask"],
}
const missing = (): never => {
  throw new Error("the program does not import this")
}
/** For a host that does not meter calls. The count goes round and is never used up for long. */
function unmetered(): Turns {
  const budget = new WebAssembly.Global({ value: "i32", mutable: true }, UNMETERED)
  return { budget, giveWay: () => void (budget.value = UNMETERED) }
}
const UNMETERED = 0x7fff_ffff

/** What happens at a step, in the build for tests. */
export const Mishap = { TRAP: "trap", STUCK: "stuck" } as const
export type Mishap = (typeof Mishap)[keyof typeof Mishap]
/** Where a Worker says that it is stuck, counted in words of the tables. */
export const stuckAt = (worker: number): number => (AREAS_START + worker * AREA.BYTES + AREA.STUCK) >> 2

export class RustCore {
  /** Runs before every store and every atomic access, in the build for tests. It may throw, and nothing in the module can catch that. */
  onStep: (() => void) | undefined
  readonly kernel: WebAssembly.Exports
  /**
   * Calls that were answered without JavaScript, in the build for tests. Made here and not by the module beside a
   * program: in V8 a global that a module exports keeps its instance, and so the program's whole memory.
   */
  readonly taken = new WebAssembly.Global({ value: "i32", mutable: true }, 0)
  constructor(private readonly modules: CoreModules, private readonly worker: number, sim?: Sim) {
    // An earlier Worker with this number may have been ended while it wrote down a path.
    new Uint8Array(modules.tables.buffer, AREAS_START + worker * AREA.BYTES, AREA.BYTES).fill(0)
    this.kernel = new WebAssembly.Instance(modules.kernel, {
      kernel: { memory: modules.tables },
      host: { now: () => Date.now() },
      sim: (sim ?? transparent(modules.tables, () => this.onStep?.())) as unknown as WebAssembly.ModuleImports,
    }).exports
  }
  /** Put the fast calls into a program's imports. The ones that were there take over when a call cannot be fast. */
  beside(memory: WebAssembly.Memory, imports: WebAssembly.Imports, turns: Turns = unmetered()): Beside {
    const own = imports as Imports
    const wanted = Object.entries(CALLS).flatMap(([module, names]) => names.map((name) => ({ from: own[module], name })))
    const slow: Record<string, WebAssembly.ImportValue> = {}
    for (const { from, name } of wanted) slow[name] = from?.[name] ?? missing
    const { exports } = new WebAssembly.Instance(this.modules.bridge, {
      program: { memory }, kernel: this.kernel, slow, turns: { budget: turns.budget, give_way: turns.giveWay }, test: { taken: this.taken },
    })
    for (const { from, name } of wanted) if (from?.[name]) from[name] = exports[name]!
    const { current } = exports as unknown as BridgeExports
    return new Beside(current, this.worker)
  }
  /** Let this Worker meet a mishap at a later step of a call. */
  arm(steps: number, mishap: Mishap): void {
    let left = steps
    this.onStep = () => {
      if (left-- > 0) return
      this.onStep = undefined
      if (mishap === Mishap.TRAP) throw raise()
      const words = new Int32Array(this.modules.tables.buffer)
      const at = stuckAt(this.worker)
      Atomics.store(words, at, 1)
      for (;;) Atomics.wait(words, at, 1)
    }
  }
  disarm(): void {
    this.onStep = undefined
  }
}
