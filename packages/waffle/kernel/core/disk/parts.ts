/** A disk Worker links the page's core before it can use its own area of the tables. */
import { inTypeScript } from "../../../store/disk/helpers.ts"
import { diskFrom, type DiskParts, Kernel } from "../../core.ts"
import type { DiskSetup } from "../../page/disk-messages.ts"
import { DISK_OWNER } from "../../tables/layout.ts"
import { TableOwner } from "../host/table-owner.ts"

export interface DiskStart {
  readonly kernel: TableOwner
  /** Only after the previous Worker has given up the area. */
  begin(): DiskParts
}

export function diskStart(
  { memory, at, core, bell }: Pick<DiskSetup, "memory" | "at" | "core" | "bell">,
  link = diskFrom,
): DiskStart {
  if (core) {
    const kernel = new TableOwner(memory, at, DISK_OWNER, bell)
    const begin = link(core, kernel)
    if (!begin) throw new Error("the disk Worker could not link its core")
    return { kernel, begin }
  }
  const kernel = new Kernel(memory, at, DISK_OWNER, bell)
  return {
    kernel,
    begin: () => ({ make: inTypeScript, answered: () => kernel.wakeDiskWaiters() }),
  }
}
