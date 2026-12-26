import { layoutOf, SharedStore, type StoreSizes } from "../kernel/core.ts"
import type { SharedDisk } from "../../store/disk/disk.ts"
import type { Emptied } from "../../store/disk/emptied.ts"
import { openVolume } from "../../store/disk/volume.ts"
import type { MemoryFile } from "./memory-file.ts"

const DISK = 9
const PROGRAMS = 1

export interface Mounted {
  readonly store: SharedStore
  readonly disk: SharedDisk
}
/** The volume in `file` as a new page has it, with the disk Worker's part in the same thread. `emptied` as for `openVolume`. */
export function mounted(file: MemoryFile, sizes: StoreSizes, emptied?: Emptied): Mounted {
  const at = layoutOf(sizes)
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, DISK, file, undefined, emptied)
  const store = new SharedStore(memory, at, PROGRAMS)
  store.onSync = () => disk.commit()
  store.loader = disk.loader
  return { store, disk }
}
