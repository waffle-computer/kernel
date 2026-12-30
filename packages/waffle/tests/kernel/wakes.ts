/** A process is waiting for the page, or a disk reply has arrived between two calls. */
import { RustCore } from "../../kernel/core/core.ts"
import { DiskCore } from "../../kernel/core/disk/disk.ts"
import type { Kernel } from "../../kernel/core.ts"
import { P } from "../../kernel/tables/layout.ts"
import { completed } from "./host-reply.ts"

export class Wakes {
  constructor(private readonly kernel: Kernel) {}
  wakeProcess(slot: number): void {
  const { kernel } = this
  const { core } = kernel
  if (!core) return kernel.wakeProcess(slot)
  const before = kernel.proc(slot, P.Wake)
  completed(core.wakeProcess(slot), "wake the process")
  if (kernel.proc(slot, P.Wake) === before)
    throw new Error(`process ${slot} did not hear the wake`)
}

/** A single reply wakes the disk's waiters. Losing the disk Worker would wake everybody. */
diskAnswered(): void {
  const { kernel } = this
  const { core } = kernel
  if (!core) return kernel.wakeDiskWaiters()
  if (!(core instanceof RustCore)) throw new Error("the selected host cannot answer for a disk")
  new DiskCore(core).answered()
}
}
