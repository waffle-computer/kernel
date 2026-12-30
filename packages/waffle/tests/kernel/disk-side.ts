/**
 * What the disk Worker does in the tables, for a test in which it shares the thread with everybody. It is in the language that the test
 * file has chosen, see `chooseForFile` of `scene.ts`.
 */
import type { SharedDisk } from "../../store/disk/disk.ts"
import { DISK_OWNER } from "../../kernel/tables/layout.ts"
import { Kernel } from "./core.ts"
import type { KernelLayout } from "../../kernel/tables/memory.ts"
import { answering, type DiskSide } from "./world.ts"

interface Beside extends DiskSide {
  /** From now on this disk wakes whoever has waited for it. */
  readonly wakes: (disk: SharedDisk) => SharedDisk
}
export function diskSide(memory: SharedArrayBuffer, at: KernelLayout): Beside {
  const kernel = new Kernel(memory, at, DISK_OWNER)
  const side = answering.disk(kernel)
  const wakes = (disk: SharedDisk): SharedDisk => {
    disk.onAnswered = side.answered
    disk.lock.onDropped = kernel.mutex.onDropped
    return disk
  }
  return { ...side, wakes }
}
