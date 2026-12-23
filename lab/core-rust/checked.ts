/** The Rust module for tests: it can be made to stop at any step, and it counts. A page needs nothing of this. */
import { stepped } from "../combined/core/checked.ts"
import type { KernelLayout } from "../combined/kernel/memory.ts"
import { type CoreModules, type Imports, RustCore } from "./core.ts"
import { type Sim, transparent } from "./sim.ts"

/** The calls of a program, by the numbers that `bridge` tells. */
export const CALLS = ["path_open_mode", "path_open", "fd_close", "dup", "fd_dup", "path_filestat_ext", "signal_mask"] as const
export interface Counted {
  /** Answered without JavaScript. */
  taken: number
  /** Went on to TypeScript. */
  missed: number
}
/** What the calls of one Worker needed. */
export class Tally {
  readonly calls: Record<string, Counted> = Object.fromEntries(CALLS.map((name) => [name, { taken: 0, missed: 0 }]))
  /** The paths of those that went on. */
  readonly paths = new Map<string, number>()
  tell(memory: WebAssembly.Memory, call: number, isMissed: boolean, at: number, bytes: number): void {
    const name = CALLS[call]!
    this.calls[name]![isMissed ? "missed" : "taken"]++
    if (!isMissed || bytes === 0) return
    const path = `${name} ${String.fromCharCode(...new Uint8Array(memory.buffer).slice(at >>> 0, (at >>> 0) + Math.min(bytes, 200)))}`
    this.paths.set(path, (this.paths.get(path) ?? 0) + 1)
  }
  /** One line per call, and the paths that went on most. */
  report(): string {
    const calls = Object.entries(this.calls).filter(([, { taken, missed }]) => taken + missed > 0)
    const paths = Array.from(this.paths).sort(([, a], [, b]) => b - a).slice(0, 40)
    return calls.map(([name, { taken, missed }]) => `${name}: ${taken} in Rust, ${missed} in TypeScript`).concat(paths.map(([path, count]) => `  ${count} ${path}`)).join("\n")
  }
  clear(): void {
    this.paths.clear()
    for (const counted of Object.values(this.calls)) counted.taken = counted.missed = 0
  }
  get taken(): number {
    return Object.values(this.calls).reduce((sum, { taken }) => sum + taken, 0)
  }
}

export class CheckedCore extends RustCore {
  readonly tally = new Tally()
  /** `before` runs before every store and every atomic access. It may throw, and nothing in the module can catch that. */
  constructor(modules: CoreModules, at: KernelLayout, worker: number, before: () => void = stepped, sim: Sim = transparent(modules.tables, before)) {
    super(modules, at, worker, { sim: sim as unknown as Record<string, WebAssembly.ImportValue> })
  }
  protected override test(memory: WebAssembly.Memory): Imports {
    return { test: { tell: (call: number, missed: number, at: number, bytes: number) => this.tally.tell(memory, call, missed !== 0, at, bytes) } }
  }
}
const isChecked = ({ kernel }: CoreModules): boolean => WebAssembly.Module.imports(kernel).some(({ module }) => module === "sim")
/** The core of one Worker, for whichever build these modules are. */
export const coreOf = (modules: CoreModules, at: KernelLayout, worker: number): RustCore => (isChecked(modules) ? new CheckedCore(modules, at, worker) : new RustCore(modules, at, worker))
/** What its calls needed, if it is the one for tests. */
export const tallyOf = (core: RustCore | undefined): Tally | undefined => (core instanceof CheckedCore ? core.tally : undefined)
