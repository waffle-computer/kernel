/** What a program does with its signals, whichever core the kernel has. */
import { type Kernel, type MaskChange, P, takeSignal } from "../../../kernel/core.ts"
import { ProgramInRust } from "../../rust/program.ts"
import { fastCallsOf, processWord, type Tables, untilAnswered, untilWoken } from "../tables.ts"

/** A program has signal 1 at bit 0 of its mask, and the tables have it at bit 1. */
const SET_AT = 8
const MEMORY_BYTES = 16
export const maskOf = (signal: number): number => 1 << signal

export interface SignalCalls {
  /** What a program that computes asks from time to time: whether a signal has ended it. */
  isOver(): boolean
  /**
   * Holds these signals back, or lets them in. When something has come that the thread lets in, that is handled first, as in the
   * import of a program. `isDone` does it, and says whether the program goes no further. Then nothing changes, and this is true too.
   */
  change(how: MaskChange, signals: number, isDone: () => boolean): boolean
  /** The signal whose handler has to run now, or 0. */
  claim(): number
  /** Sleeps until somebody calls the thread. */
  sleep(): void
  /** Takes this signal although the thread holds it back, or sleeps until it comes, as `sigwait` does. Answers the signal. */
  waitFor(signal: number): number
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
  isOver(): boolean {
    return processWord(this.kernel, this.slot, P.Kill) !== 0
  }
  /** As the import does it. */
  change(how: MaskChange, signals: number, isDone: () => boolean): boolean {
    const { calls, slot, home, view } = this
    view.setInt32(SET_AT, signals >> 1, true)
    if (calls.quickMask(slot, home, view, MEMORY_BYTES, how, SET_AT, 0) === 0) return false
    if (isDone()) return true
    calls.mask(slot, view, MEMORY_BYTES, how, SET_AT, 0)
    return false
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
  waitFor(signal: number): number {
    const { kernel, slot } = this
    return untilAnswered(kernel, slot, () => takeSignal(kernel, slot, maskOf(signal), false))
  }
  kill(pid: number, signal: number): number {
    return this.kernel.kill(pid, signal, this.slot)
  }
}
class InRust implements SignalCalls {
  private readonly kernel: Kernel
  private readonly program: ProgramInRust
  constructor(
    { kernel }: Tables,
    private readonly slot: number,
  ) {
    this.kernel = kernel
    this.program = new ProgramInRust(kernel, slot)
  }
  /** Once the tables say so, the core has to say it too. A real program learns it from there and nowhere else. */
  isOver(): boolean {
    if (processWord(this.kernel, this.slot, P.Kill) === 0) return false
    if (!this.program.isCalled())
      throw new Error("the core in Rust does not tell a program that a signal has ended it")
    return true
  }
  change(how: MaskChange, signals: number, isDone: () => boolean): boolean {
    return this.program.changeMask(how, signals, isDone)
  }
  claim(): number {
    const { program } = this
    return program.isCalled() ? program.claimSignal() : 0
  }
  sleep(): void {
    this.program.untilCalled()
  }
  waitFor(signal: number): number {
    return this.program.waitFor(maskOf(signal))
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
