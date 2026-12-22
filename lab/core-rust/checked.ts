/** The Rust module for tests: it can be made to trap or to stand still at any step. A page needs nothing of this. */
import { raise } from "../abi/trap.ts"
import { AREAS_START } from "../combined/kernel/memory.ts"
import { AREA } from "./area.ts"
import { type CoreModules, RustCore } from "./core.ts"
import { type Sim, transparent } from "./sim.ts"

/** What happens at a step. */
export const Mishap = { TRAP: "trap", STUCK: "stuck" } as const
export type Mishap = (typeof Mishap)[keyof typeof Mishap]
/** Where a Worker says that it is stuck, counted in words of the tables. */
export const stuckAt = (worker: number): number => (AREAS_START + worker * AREA.BYTES + AREA.STUCK) >> 2

/** A step function that lets everything pass until `steps` have gone by. It calls `disarm` before the mishap. */
export function after(steps: number, mishap: Mishap, words: Int32Array, worker: number, disarm: () => void): () => void {
  let left = steps
  return () => {
    if (left-- > 0) return
    disarm()
    if (mishap === Mishap.TRAP) throw raise()
    const at = stuckAt(worker)
    Atomics.store(words, at, 1)
    for (;;) Atomics.wait(words, at, 1)
  }
}

/** Runs before every store and every atomic access. It may throw, and nothing in the module can catch that. */
interface Steps { on: (() => void) | undefined }
export class CheckedCore extends RustCore {
  constructor(
    private readonly tables: WebAssembly.Memory,
    modules: CoreModules,
    private readonly number: number,
    readonly steps: Steps = { on: undefined },
    /**
     * Calls that were answered without JavaScript. Made here and not by the module beside a program: in V8 a global that
     * a module exports keeps its instance, and so the program's whole memory.
     */
    readonly taken = new WebAssembly.Global({ value: "i32", mutable: true }, 0),
    sim: Sim = transparent(tables, () => steps.on?.()),
  ) {
    super(modules, number, { sim: sim as unknown as Record<string, WebAssembly.ImportValue>, test: { taken } })
  }
  /** Let this Worker meet a mishap at a later step of a call. */
  arm(steps: number, mishap: Mishap): void {
    this.steps.on = after(steps, mishap, new Int32Array(this.tables.buffer), this.number, () => this.disarm())
  }
  disarm(): void {
    this.steps.on = undefined
  }
}
/** The core of one Worker, for whichever build these modules are. */
export function coreOf(modules: CoreModules, worker: number): RustCore {
  const isChecked = WebAssembly.Module.imports(modules.kernel).some(({ module }) => module === "sim")
  return isChecked ? new CheckedCore(modules.tables, modules, worker) : new RustCore(modules, worker)
}
/** For tests of a host whose core may be the checked one. */
export const checkedOf = (core: RustCore | undefined): CheckedCore | undefined => (core instanceof CheckedCore ? core : undefined)
