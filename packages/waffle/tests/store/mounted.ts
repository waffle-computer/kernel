/** Small volumes and the programs that use them. A test file chooses its core first, see `chooseForFile` in `../kernel/scene.ts`. */
import { DISK_OWNER } from "../../kernel/tables/layout.ts"
import { Durable, type Sizes as StoreSizes } from "../../kernel/tables/store.ts"
import { formatFiles } from "../kernel/core.ts"
import { type KernelLayout, kernelLayout } from "../../kernel/tables/memory.ts"
import type { SharedDisk, Volume } from "../../store/disk/disk.ts"
import type { DiskFile } from "../../store/disk/disk-file.ts"
import type { Emptied } from "../../store/disk/emptied.ts"
import { type Rescued, rescueLater, rescueVolume } from "../../store/disk/rescue.ts"
import { type Needs, openVolume } from "../../store/disk/volume.ts"
import { diskSide } from "../kernel/disk-side.ts"
import { newWorker, OTHER, tablesFor, WORKER } from "../kernel/world.ts"
import { Programs } from "./programs.ts"

/** The lock knows each Worker by a number that is one more than its own. */
export const DISK = DISK_OWNER + 1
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
export function mounted(
  file: DiskFile,
  sizes: Sizes & { readonly memoryPages?: number },
  emptied?: Emptied,
  needs?: Needs,
): Mounted {
  const at = layoutFor(sizes)
  const memory = tablesFor(at)
  const { make } = diskSide(memory, at)
  const disk = openVolume(memory, at, file, sizes.memoryPages, emptied, make, needs)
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
  const { make } = diskSide(memory, at)
  const bytes = new Uint8Array(memory)
  const first = bytes.slice()
  return (file) => {
    bytes.set(first)
    return openVolume(memory, at, file, undefined, emptied, make).volume
  }
}
/** What can still be read of a damaged volume. */
export function rescued(file: DiskFile, sizes: Sizes): Rescued & { readonly store: Programs } {
  const at = layoutFor(sizes)
  const memory = tablesFor(at)
  const volume = rescueVolume(memory, at, file, diskSide(memory, at).make)
  return { ...volume, store: new Programs(newWorker(memory, at, WORKER, []), volume.disk) }
}
/** The commits after a gap by themselves, or undefined when there are none. */
export function rescuedLater(file: DiskFile, sizes: Sizes): Programs | undefined {
  const at = layoutFor(sizes)
  const memory = tablesFor(at)
  const later = rescueLater(memory, at, file, diskSide(memory, at).make)
  return later && new Programs(newWorker(memory, at, WORKER, []), later.disk)
}
/** Programs in another Worker, on the same tables. No disk answers them. */
export const beside = ({ memory, at }: Programs): Programs =>
  new Programs(newWorker(memory, at, OTHER, []))
/** Files that are only in memory. */
export function inMemory(sizes: Sizes): Programs {
  const at = layoutFor(sizes)
  const memory = tablesFor(at)
  formatFiles(memory, at, Durable.NO)
  return new Programs(newWorker(memory, at, WORKER, []))
}
