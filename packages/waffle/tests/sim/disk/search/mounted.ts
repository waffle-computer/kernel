import { layoutOf, type Sizes as StoreSizes } from "../../../../kernel/tables/store.ts"
import { SharedStore } from "../../../kernel/core.ts"
import type { SharedDisk } from "../../../../store/disk/disk.ts"
import type { DiskFile } from "../../../../store/disk/disk-file.ts"
import { openVolume } from "../../../../store/disk/volume.ts"

export const DISK = 9
const PROGRAMS = 1

// The store logs what it could not read or write, which these searches cause on purpose.
console.error = () => {}

export interface Mounted {
  readonly store: SharedStore
  readonly disk: SharedDisk
}
/** The volume in `file` as a new page has it, with the disk Worker's part in the same thread. Nobody answers a sync yet. */
export function mounted(file: DiskFile, sizes: StoreSizes): Mounted {
  const at = layoutOf(sizes)
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, DISK, file)
  const store = new SharedStore(memory, at, PROGRAMS)
  store.loader = disk.loader
  return { store, disk }
}
