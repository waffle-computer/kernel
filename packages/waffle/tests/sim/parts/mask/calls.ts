/** What a program does with its signals. */
import type { WorkerInRust } from "../../../../kernel/core/host/worker-in-rust.ts"
import type { MaskChange } from "../../../../kernel/tables/process.ts"
import { P } from "../../../../kernel/tables/layout.ts"
import { ProgramInRust } from "../../rust/program.ts"
import { processWord } from "../tables.ts"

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
  /** Run a handler that is due before putting off signals for the rest of this thread's life. */
  putOff(handle: () => void): void
  /** Sleeps until somebody calls the thread. */
  sleep(): void
  /** Takes this signal although the thread holds it back, or sleeps until it comes, as `sigwait` does. Answers the signal. */
  waitFor(signal: number): number
  /** 0, or a negative errno. */
  kill(pid: number, signal: number): number
}
class InRust implements SignalCalls {
  private readonly program: ProgramInRust
  constructor(
    private readonly kernel: WorkerInRust,
    private readonly slot: number,
  ) {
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
  putOff(handle: () => void): void {
    // `claim` asks the module whether a handler is due.
    handle()
    this.kernel.changes.critical(this.slot, true)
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
export const signalCallsFor = (kernel: WorkerInRust, slot: number): SignalCalls =>
  new InRust(kernel, slot)
