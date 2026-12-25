import {
  DISK_OWNER,
  type KernelLayout,
  kernelLayout,
  SharedStore,
  type StoreSizes,
} from "../kernel/core.ts"
import type { SharedDisk } from "../../store/disk/disk.ts"
import type { DiskFile } from "../../store/disk/disk-file.ts"
import type { Emptied } from "../../store/disk/emptied.ts"
import { type Rescued, rescueVolume } from "../../store/disk/rescue.ts"
import { openVolume } from "../../store/disk/volume.ts"
import { coreFile } from "../kernel/core/files.ts"
import { chooseCore } from "../kernel/core/version.ts"
import { newWorker, OTHER, tablesFor, WORKER } from "../kernel/world.ts"
import { Programs } from "./programs.ts"

await chooseCore(process.env.LAB_CORE, coreFile)

/** The lock knows each Worker by a number that is one more than its own. */
const DISK = DISK_OWNER + 1
/** So few that new tables take little time. */
const FEWEST = { processes: 32, pipes: 16, blocks: 32 }

/** The rows for files, and the pages for what is in them. There are twice as many rows for names. */
export type Sizes = Pick<StoreSizes, "inodes" | "pages">
const layoutFor = ({ inodes, pages }: Sizes): KernelLayout =>
  kernelLayout({ ...FEWEST, rows: inodes, pages })

export interface Mounted {
  readonly store: Programs
  readonly disk: SharedDisk
}
/** The volume in `file` as a new page has it, with the disk Worker's part in the same thread. `emptied` as for `openVolume`. */
export function mounted(file: DiskFile, sizes: Sizes, emptied?: Emptied): Mounted {
  const at = layoutFor(sizes)
  const memory = tablesFor(at)
  const disk = openVolume(memory, at, DISK, file, 0, emptied)
  return { store: new Programs(newWorker(memory, at, WORKER, []), disk), disk }
}
/** What can still be read of a damaged volume. */
export function rescued(file: DiskFile, sizes: Sizes): Rescued & { readonly store: Programs } {
  const at = layoutFor(sizes)
  const memory = tablesFor(at)
  const volume = rescueVolume(memory, at, DISK, file)
  return { ...volume, store: new Programs(newWorker(memory, at, WORKER, []), volume.disk) }
}
/** Programs in another Worker, on the same tables. No disk answers them. */
export const beside = ({ memory, at }: Programs): Programs =>
  new Programs(newWorker(memory, at, OTHER, []), undefined, OTHER)
/** Files that are only in memory. */
export function inMemory(sizes: Sizes): Programs {
  const at = layoutFor(sizes)
  const memory = tablesFor(at)
  SharedStore.format(memory, at, false)
  return new Programs(newWorker(memory, at, WORKER, []))
}
