/** The Rust module for tests: it can be made to stop at any step, and it counts. A page needs nothing of this. */
import { stepped } from "../../packages/waffle/kernel/worker/stepped.ts"
import { ownWork } from "../combined/core/mishap.ts"
import { type Around, type CoreModules, type Imports, RustCore } from "../../packages/waffle/kernel/core/core.ts"
import { type Sim, transparent } from "./sim.ts"

/** The calls of a program, by the numbers that `bridge` tells. */
export const CALLS = ["path_open_mode", "path_open", "fd_close", "dup", "fd_dup", "path_filestat_ext", "signal_mask", "fd_read", "fd_write", "pipe2", "waitid"] as const
/** What the hosts ask for. */
const HOST_CALLS = ["fork", "end"] as const
export interface Counted {
  /** Answered without JavaScript. */
  taken: number
  /** Went on to TypeScript. */
  missed: number
}
/** What the calls of one Worker needed. */
export class Tally {
  readonly calls: Record<string, Counted> = Object.fromEntries((CALLS as readonly string[]).concat(HOST_CALLS).map((name) => [name, { taken: 0, missed: 0 }]))
  /** The paths of those that went on. */
  readonly paths = new Map<string, number>()
  tell(memory: WebAssembly.Memory, call: number, isMissed: boolean, at: number, bytes: number): void {
    const name = CALLS[call]!
    this.calls[name]![isMissed ? "missed" : "taken"]++
    if (!isMissed || bytes === 0) return
    const path = `${name} ${String.fromCharCode(...new Uint8Array(memory.buffer).slice(at >>> 0, (at >>> 0) + Math.min(bytes, 200)))}`
    this.paths.set(path, (this.paths.get(path) ?? 0) + 1)
  }
  count(name: string, isTaken: boolean): void {
    this.calls[name]![isTaken ? "taken" : "missed"]++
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
  constructor(modules: CoreModules, around: Around, before: () => void = stepped, sim: Sim = transparent(modules.tables, before)) {
    super(modules, around, { sim: sim as unknown as Record<string, WebAssembly.ImportValue> })
  }
  protected override test(memory: WebAssembly.Memory): Imports {
    const tell = (call: number, missed: number, at: number, bytes: number): void => {
      this.mustBeFree(CALLS[call]!)
      this.tally.tell(memory, call, missed !== 0, at, bytes)
    }
    return { test: { tell } }
  }
  /** No JavaScript runs while the module has the lock, unless a call before trapped with it. */
  private mustBeFree(what: string): void {
    if (ownWork.traps > 0) return
    if (this.around.mutex.holder === this.worker + 1) throw new Error(`${what} calls JavaScript with the lock held`)
  }
  protected override now(): number {
    this.mustBeFree("now")
    return super.now()
  }
  protected override woken(slot: number): void {
    this.mustBeFree("woken")
    super.woken(slot)
  }
  protected override notes(): void {
    this.mustBeFree("notes")
    super.notes()
  }
  private forHost<T>(work: () => T): T {
    ownWork.depth++
    try {
      return work()
    } finally {
      ownWork.depth--
    }
  }
  override fork(caller: number): number | undefined {
    const slot = this.forHost(() => super.fork(caller))
    this.mustBeFree("fork")
    this.tally.count("fork", slot !== undefined)
    return slot
  }
  override end(slot: number, status: number): boolean {
    const isDone = this.forHost(() => super.end(slot, status))
    this.mustBeFree("end")
    this.tally.count("end", isDone)
    return isDone
  }
}
const isChecked = ({ kernel }: CoreModules): boolean => WebAssembly.Module.imports(kernel).some(({ module }) => module === "sim")
/** The core of one Worker, for whichever build these modules are. */
export const coreOf = (modules: CoreModules, around: Around): RustCore => (isChecked(modules) ? new CheckedCore(modules, around) : new RustCore(modules, around))
/** What its calls needed, if it is the one for tests. */
export const tallyOf = (core: RustCore | undefined): Tally | undefined => (core instanceof CheckedCore ? core.tally : undefined)
