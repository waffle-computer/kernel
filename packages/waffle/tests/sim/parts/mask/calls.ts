/** What a program does with its signals, whichever core the kernel has. */
import type { Kernel, MaskChange } from "../../../kernel/core.ts"
import { ProgramInRust } from "../../rust/program.ts"
import { fastCallsOf, type Tables, untilWoken } from "../tables.ts"

/** A program has signal 1 at bit 0 of its mask, and the tables have it at bit 1. */
const SET_AT = 8
const MEMORY_BYTES = 16
export const maskOf = (signal: number): number => 1 << signal

export interface SignalCalls {
  /** Holds these signals back, or lets them in. */
  change(how: MaskChange, signals: number): void
  /** The signal whose handler has to run now, or 0. */
  claim(): number
  /** Sleeps until somebody calls the thread. */
  sleep(): void
  /** 0, or a negative errno. */
  kill(pid: number, signal: number): number
}
class InTypeScript implements SignalCalls {
  private readonly calls: ReturnType<typeof fastCallsOf>
  private readonly kernel: Kernel
  /** Where the program has its mask. */
  private readonly view = new DataView(new ArrayBuffer(MEMORY_BYTES))
  constructor(
    tables: Tables,
    private readonly slot: number,
    /** The row of its process. */
    private readonly home: number,
  ) {
    this.calls = fastCallsOf(tables)
    this.kernel = tables.kernel
  }
  /** As the import does it. */
  change(how: MaskChange, signals: number): void {
    const { calls, slot, home, view } = this
    view.setInt32(SET_AT, signals >> 1, true)
    if (calls.quickMask(slot, home, view, MEMORY_BYTES, how, SET_AT, 0) === 0) return
    calls.mask(slot, view, MEMORY_BYTES, how, SET_AT, 0)
  }
  claim(): number {
    const { kernel, slot } = this
    return kernel.deliverable(slot) ? kernel.claimSignal(slot) : 0
  }
  /** Without the lock, as `nanosleep` does. */
  sleep(): void {
    const { kernel, slot } = this
    kernel.blockUntil(slot)
    if (!kernel.deliverable(slot)) untilWoken(kernel, slot)
  }
  kill(pid: number, signal: number): number {
    return this.kernel.kill(pid, signal, this.slot)
  }
}
class InRust implements SignalCalls {
  private readonly program: ProgramInRust
  constructor({ kernel }: Tables, slot: number) {
    this.program = new ProgramInRust(kernel, slot)
  }
  change(how: MaskChange, signals: number): void {
    this.program.changeMask(how, signals)
  }
  claim(): number {
    const { program } = this
    return program.isCalled() ? program.claimSignal() : 0
  }
  sleep(): void {
    this.program.untilCalled()
  }
  kill(pid: number, signal: number): number {
    return this.program.kill(pid, signal)
  }
}
export const signalCallsFor = (
  tables: Tables,
  slot: number,
  home: number,
  isInRust: boolean,
): SignalCalls => new (isInRust ? InRust : InTypeScript)(tables, slot, home)
