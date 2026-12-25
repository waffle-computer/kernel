import { layoutOf, SharedStore, type StoreSizes } from "../kernel/core.ts"
import type { SharedDisk } from "../../store/disk/disk.ts"
import type { DiskFile } from "../../store/disk/disk-file.ts"
import type { Emptied } from "../../store/disk/emptied.ts"
import { type Rescued, rescueVolume } from "../../store/disk/rescue.ts"
import { openVolume } from "../../store/disk/volume.ts"
import type { Programs } from "./programs.ts"

const DISK = 9
const [PROGRAMS, OTHERS] = [1, 2]

export interface Mounted {
  readonly store: SharedStore
  readonly disk: SharedDisk
}
/** The volume in `file` as a new page has it, with the disk Worker's part in the same thread. `emptied` as for `openVolume`. */
export function mounted(file: DiskFile, sizes: StoreSizes, emptied?: Emptied): Mounted {
  const at = layoutOf(sizes)
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, DISK, file, 0, emptied)
  const store = new SharedStore(memory, at, PROGRAMS)
  store.onSync = () => disk.commit()
  store.loader = disk.loader
  return { store, disk }
}
/** What can still be read of a damaged volume. */
export function rescued(file: DiskFile, sizes: StoreSizes): Rescued & { readonly store: Programs } {
  const at = layoutOf(sizes)
  const memory = new SharedArrayBuffer(at.bytes)
  const volume = rescueVolume(memory, at, DISK, file)
  const store = new SharedStore(memory, at, PROGRAMS)
  store.onSync = () => volume.disk.commit()
  store.loader = volume.disk.loader
  return { ...volume, store }
}
/** Programs in another Worker, on the same tables. No disk answers them. */
export const beside = ({ memory, at }: Programs): Programs => new SharedStore(memory, at, OTHERS)
/** Files that are only in memory. */
export function inMemory(sizes: StoreSizes): Programs {
  const at = layoutOf(sizes)
  const memory = new SharedArrayBuffer(at.bytes)
  SharedStore.format(memory, at, false)
  return new SharedStore(memory, at, PROGRAMS)
}
