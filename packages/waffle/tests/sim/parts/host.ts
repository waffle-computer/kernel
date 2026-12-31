/** What a Worker and the page do for processes, beside the calls that a program makes by itself. Whichever core the kernel has. */
import type { HostCalls } from "../../../kernel/core/host-calls.ts"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import type { TableOwner } from "../../../kernel/core/host/table-owner.ts"
import type { PageOwner } from "../../../kernel/core/page-in-rust.ts"
import type { WorkerKernel } from "../../../kernel/worker/task/binding.ts"
import { Kernel } from "../../kernel/core.ts"
import { WaitHow, WaitEvent, type WaitFor } from "../../../kernel/tables/process.ts"
import { WOULD_BLOCK } from "../../../kernel/tables/layout.ts"

/** The page may not wait for the lock. When somebody has it, each call that takes it throws there, with nothing changed. */
export interface Host {
  /** This Worker is ready for programs. */
  begin(): void
  /** Others may give this Worker something to do. */
  setIdle(isIdle: boolean): void
  /** From now on only this start of the Worker may change the tables. */
  allow(worker: number, birth: number): void
  /** Tells every Worker to stop. */
  dismissAll(): void
  /** 0, or an errno below 0. */
  close(slot: number, fd: number): number
  /** The new descriptor, or an errno below 0. */
  dup(slot: number, fd: number, target: number, exact: boolean, closesWithExec: boolean): number
  /** The program is over, or only this thread of it. */
  end(slot: number, status: number): void
  /** The first of so many blocks as this needs, or `NONE`. */
  reserve(slot: number, bytes: number): number
  releaseBlocks(first: number, bytes: number): void
  killGroup(group: number, signal: number): number
  /** Read the child's number and status in `out` only on success (0). Otherwise returns a negative errno or `WOULD_BLOCK`. */
  wait(
    slot: number,
    which: WaitFor,
    id: number,
    waits: boolean,
    out: Int32Array,
    keep?: boolean,
    events?: number,
  ): number
}

/** Each call goes straight to the module. One that it leaves to TypeScript ends the run, see `useRust`. */
class InRust implements Host {
  constructor(private readonly kernel: TableOwner) {}
  /** The page has it only from call to call. */
  private get core(): HostCalls {
    return this.kernel.core!
  }
  begin(): void {
    this.core.beReady()
  }
  setIdle(isIdle: boolean): void {
    this.core.setIdle(isIdle)
  }
  allow(worker: number, birth: number): void {
    this.core.allow(worker, birth)
  }
  dismissAll(): void {
    this.core.dismissAll()
  }
  close(slot: number, fd: number): number {
    return this.core.close(slot, fd)!
  }
  dup(slot: number, fd: number, target: number, exact: boolean, closesWithExec: boolean): number {
    return this.core.dup(slot, fd, target, exact, closesWithExec)!
  }
  end(slot: number, status: number): void {
    const needsWorker = this.core.end(slot, status)
    if (needsWorker) throw new Error("a process goes on with a program, and nobody here starts any")
  }
  reserve(slot: number, bytes: number): number {
    return this.core.reserve(slot, bytes)
  }
  releaseBlocks(first: number, bytes: number): void {
    this.core.releaseBlocks(first, bytes)
  }
  killGroup(group: number, signal: number): number {
    return this.core.signalGroup(group, signal)!
  }
  wait(
    slot: number,
    which: WaitFor,
    id: number,
    waits: boolean,
    out: Int32Array,
    keep = false,
    events = WaitEvent.Ended,
  ): number {
    const { core, kernel } = this
    const how =
      (waits ? 0 : WaitHow.RETURNS) | (keep ? WaitHow.KEEPS : 0) | (events << WaitHow.EVENTS_SHIFT)
    const { answer, value, status } = core.wait(slot, which, id, how)!
    if (answer === Answer.NOT_YET) {
      kernel.parkedAt = value
      return WOULD_BLOCK
    }
    if (answer < 0) return answer
    out[0] = value
    out[1] = status
    return 0
  }
}
/** The kernel's tables in TypeScript offer the same by themselves. */
export const hostOf = (kernel: WorkerKernel | PageOwner): Host =>
  kernel instanceof Kernel ? kernel : new InRust(kernel)
