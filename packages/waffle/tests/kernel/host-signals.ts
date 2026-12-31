/** Signals sent by a system or one of its programs to a process in the same tables. */
import { SignalMode } from "../../kernel/abi/wire.ts"
import type { Scheduler } from "../../kernel/core/host/scheduler.ts"
import { answerOf } from "../../kernel/core/reply.ts"
import { comparisonKernel } from "./processes.ts"
import { Disposition, type MaskChange } from "../../kernel/tables/process.ts"
import { NONE, P } from "../../kernel/tables/layout.ts"
import { completed } from "./host-reply.ts"

interface Handlers {
  dispose(caller: number, signal: number, mode: SignalMode): number
}

export class HostSignals {
  constructor(private readonly kernel: Scheduler) {}
  trySignal(pid: number, signal: number, from = NONE): number {
    const { kernel } = this
    const { core } = kernel
    if (!core) return comparisonKernel(kernel).kill(pid, signal, from)
    const answer = from === NONE ? core.signalProcess(pid, signal) : core.kill(from, pid, signal)
    if (answer === undefined) throw new Error("the host did not signal the process")
    return answer
  }

  tryGroup(group: number, signal: number): number {
    const { kernel } = this
    const { core } = kernel
    if (!core) return comparisonKernel(kernel).killGroup(group, signal)
    const answer = core.signalGroup(group, signal)
    if (answer === undefined) throw new Error("the host did not signal the group")
    return answer
  }

  /** Setup can continue only if the signal was accepted. Cases that try a refusal keep the errno. */
  kill(pid: number, signal: number, from = NONE): number {
    const result = this.trySignal(pid, signal, from)
    if (result !== 0) throw new Error(`could not signal the process: ${result}`)
    return result
  }

  /** The program has a handler for this from now on. */
  handle(slot: number, signal: number): void {
    const answer = this.dispose(slot, signal)
    if (answer !== 0) throw new Error(`could not handle the signal: ${answer}`)
  }
  private dispose(slot: number, signal: number): number {
    const { kernel } = this
    const { core } = kernel
    if (!core) return comparisonKernel(kernel).dispose(slot, signal, Disposition.Handle, false)
    const { dispose } = core.kernel as unknown as Handlers
    return answerOf(dispose(core.caller(slot), signal, SignalMode.HANDLE))
  }

  killGroup(group: number, signal: number): number {
    const result = this.tryGroup(group, signal)
    if (result !== 0) throw new Error(`could not signal the group: ${result}`)
    return result
  }

  /** The signal and whether it came from another thread belong to the same reply. */
  takeClaim(slot: number) {
    const { kernel } = this
    const { core } = kernel
    if (core) {
      const claim = core.claimSignal(slot)
      if (claim === undefined) return undefined
      if (!(claim.signal > 0) || typeof claim.isFromThread !== "boolean")
        throw new Error("invalid signal claim")
      return claim
    }
    const owner = comparisonKernel(kernel)
    const signal = owner.claimSignal(slot)
    if (!signal) return undefined
    return { signal, isFromThread: owner.isFromThread }
  }

  claimSignal(slot: number): number {
    return this.takeClaim(slot)?.signal ?? 0
  }

  changeMask(slot: number, how: MaskChange, bits: number): void {
    const { kernel } = this
    const { core } = kernel
    if (!core) return comparisonKernel(kernel).changeMask(slot, how, bits)
    completed(core.changeMask(slot, how, bits), "change the signal mask")
  }

  critical(slot: number, entering: boolean): boolean {
    const { kernel } = this
    const { core } = kernel
    if (!core) return comparisonKernel(kernel).critical(slot, entering ? 1 : -1)
    const before = kernel.proc(slot, P.Critical)
    const result = core.critical(slot, entering)
    if (typeof result !== "boolean") throw new Error("missing critical section reply")
    if (entering && kernel.proc(slot, P.Critical) !== before + 1)
      throw new Error("wrong critical section depth")
    return result
  }

  tell(slot: number, thread: number, signal: number): number {
    const { kernel } = this
    const result = (kernel.core ?? comparisonKernel(kernel)).tell(slot, thread, signal)
    if (result !== 0) throw new Error(`could not signal thread ${thread}: ${result}`)
    return result
  }

  /** Set up a wait without parking the test runner. */
  suspend(slot: number, mask: number | undefined): void {
    const { kernel } = this
    const { core } = kernel
    if (core) completed(core.suspend(slot, mask), "suspend the thread")
    else comparisonKernel(kernel).suspend(slot, mask)
    if (!kernel.proc(slot, P.Suspended)) throw new Error(`thread ${slot} did not suspend`)
  }

  endSuspend(slot: number): void {
    const { kernel } = this
    const { core } = kernel
    if (core) completed(core.endSuspend(slot), "end the wait")
    else comparisonKernel(kernel).endSuspend(slot)
    if (kernel.proc(slot, P.Suspended)) throw new Error(`thread ${slot} is still suspended`)
  }

  setSuspended(slot: number, suspended: boolean, saved: number): void {
    const { kernel } = this
    const { core } = kernel
    const state = Number(suspended)
    if (core) completed(core.setSuspended(slot, state, saved), "restore the saved wait")
    else comparisonKernel(kernel).setSuspended(slot, state, saved)
    if (kernel.proc(slot, P.Suspended) !== state || kernel.proc(slot, P.SavedMask) !== saved)
      throw new Error(`wrong saved wait for thread ${slot}`)
  }
}
