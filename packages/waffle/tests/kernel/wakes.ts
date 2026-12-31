/** A process is waiting for the page, or a disk reply has arrived between two calls. */
import type { Scheduler } from "../../kernel/core/host/scheduler.ts"
import { comparisonKernel } from "./processes.ts"
import { Futex, P } from "../../kernel/tables/layout.ts"
import { completed } from "./host-reply.ts"

export function wakeProcess(kernel: Scheduler, slot: number): void {
  const { core } = kernel
  if (!core) return comparisonKernel(kernel).wakeProcess(slot)
  const before = kernel.proc(slot, P.Wake)
  completed(core.wakeProcess(slot), "wake the process")
  if (kernel.proc(slot, P.Wake) === before) throw new Error(`process ${slot} did not hear the wake`)
}

export class Wakes {
  private answer?: () => void
  constructor(
    private readonly kernel: Scheduler,
    private readonly openDisk: () => () => void,
  ) {}
  wakeProcess(slot: number): void {
    wakeProcess(this.kernel, slot)
  }

  wakeAgain(slot: number): void {
    const { kernel } = this
    if (!kernel.core) return comparisonKernel(kernel).wakeAgain(slot)
    completed(kernel.core.wakeAgain(slot), "repeat the wake")
    if (kernel.proc(slot, P.Futex) !== Futex.Woken)
      throw new Error(`thread ${slot} did not hear its wake again`)
  }

  endWaitAt(slot: number): boolean {
    const { kernel } = this
    const woken = (kernel.core ?? comparisonKernel(kernel)).endWaitAt(slot)
    if (typeof woken !== "boolean" || kernel.proc(slot, P.Futex) !== Futex.None)
      throw new Error(`thread ${slot} did not finish waiting`)
    return woken
  }

  /** A disk export must run as the disk Worker, on its own stage. */
  diskAnswered(): void {
    this.answer ??= this.openDisk()
    this.answer()
  }
}
