/** The kernel's core in Rust, as the page and the Workers of a simulation have it. This is bundled with their program. */
import { RustCore } from "../../../kernel/core/core.ts"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import { addressesOf } from "../../../kernel/core/tables.ts"
import type { Kernel } from "../../kernel/core.ts"
import type { WasmContext } from "../threads.ts"

/** The part beside programs. Nobody has a program here, so it is a module without anything in it. */
const nothing = (): WebAssembly.Module =>
  new WebAssembly.Module(Uint8Array.of(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00))
/** The module is also told which of its planted faults counts. */
const told = ({ memory, numbers }: WasmContext, { at }: Kernel): Record<string, number> => ({
  ...addressesOf(memory, at),
  ...numbers,
})
function newCore(kernel: Kernel, wasm: WasmContext): RustCore {
  const { module, sim } = wasm.codes.core!
  const bridge = nothing()
  const modules = { kernel: module, bridge, sharedBridge: bridge, tables: wasm.memory }
  return new RustCore(modules, kernel, { sim, at: told(wasm, kernel) })
}
/** As a Worker for programs has it. */
export function useRust(kernel: Kernel, wasm: WasmContext): void {
  kernel.core = newCore(kernel, wasm)
}
/** As `PageCore` offers it: while the page has the lock, TypeScript makes every change. */
export function useRustInPage(kernel: Kernel, wasm: WasmContext): void {
  const core = newCore(kernel, wasm)
  kernel.pageCore = {
    get ready() {
      return kernel.mutex.held() ? undefined : core
    },
  }
}

interface Checks {
  change_pair(worker: number, pair: number, seen: number): number
}
/** Changes two words together, with the lock and the undo log of the core. */
export class PairInRust {
  private readonly checks: Checks
  constructor(
    private readonly kernel: Kernel,
    wasm: WasmContext,
    /** Where the words are, and three more for what each change has found there and how many there were. In bytes. */
    private readonly pair: number,
    private readonly seen: number,
  ) {
    const { module, sim } = wasm.codes.checks!
    const host = {
      woken: (slot: number) => kernel.onWake?.(slot),
      notes: () => kernel.mutex.onDropped?.(),
    }
    this.checks = new WebAssembly.Instance(module, {
      kernel: { memory: wasm.memory },
      at: told(wasm, kernel),
      host: { now: Date.now, moment: Date.now, ring() {}, spend() {}, ...host },
      sim,
    }).exports as unknown as Checks
  }
  /** Whatever breaks it off leaves the lock and half a change behind, as in any call. The caller tidies up. */
  change(): void {
    const { kernel, checks, pair, seen } = this
    while (checks.change_pair(kernel.worker, pair, seen) === Answer.BUSY) kernel.awaitLock()
  }
}
