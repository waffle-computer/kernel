/** Small volumes and the programs that use them. A test file chooses its core first, see `chooseForFile` in `../kernel/scene.ts`. */
import {
  DISK_OWNER,
  Kernel,
  type KernelLayout,
  kernelLayout,
  SharedStore,
  type StoreSizes,
} from "../kernel/core.ts"
import type { SharedDisk, Volume } from "../../store/disk/disk.ts"
import type { DiskFile } from "../../store/disk/disk-file.ts"
import type { Emptied } from "../../store/disk/emptied.ts"
import { type Rescued, rescueVolume } from "../../store/disk/rescue.ts"
import { type Needs, openVolume } from "../../store/disk/volume.ts"
import { answering, newWorker, OTHER, tablesFor, WORKER } from "../kernel/world.ts"
import { Programs } from "./programs.ts"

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
/** The volume in `file` as a new page has it, with the disk Worker's part in the same thread. `emptied` and `needs` as for `openVolume`. */
export function mounted(file: DiskFile, sizes: Sizes, emptied?: Emptied, needs?: Needs): Mounted {
  const at = layoutFor(sizes)
  const memory = tablesFor(at)
  const disk = openVolume(memory, at, DISK, file, undefined, emptied, undefined, needs)
  return { store: new Programs(newWorker(memory, at, WORKER, []), disk), disk }
}
/** The same, and what the disk Worker does in the tables is done by the core that the file has chosen. */
export function mountedByCore(file: DiskFile, sizes: Sizes): Mounted {
  const at = layoutFor(sizes)
  const memory = tablesFor(at)
  const kernel = new Kernel(memory, at, DISK_OWNER)
  const { make, answered } = answering.disk(kernel)
  const disk = openVolume(memory, at, DISK, file, undefined, undefined, make)
  disk.onAnswered = answered
  disk.lock.onDropped = kernel.mutex.onDropped
  return { store: new Programs(newWorker(memory, at, WORKER, []), disk), disk }
}
/**
 * What a page finds that opens a volume now, for a test that looks many times. All looks use the same tables, one after the other,
 * and there is no program: each would have a Wasm memory. The engine has room for few of them and then collects all garbage at once,
 * which takes long in a process with a large heap.
 */
export function looksWith(sizes: Sizes, emptied?: Emptied): (file: DiskFile) => Volume {
  const at = layoutFor(sizes)
  const memory = tablesFor(at)
  const bytes = new Uint8Array(memory)
  return (file) => {
    bytes.fill(0)
    return openVolume(memory, at, DISK, file, undefined, emptied).volume
  }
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
