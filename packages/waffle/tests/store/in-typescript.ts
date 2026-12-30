/** The volume for tests that still ask the store in TypeScript itself. It goes with the last of them, see `mounted.ts`. */
import { layoutOf, PAGE, type Sizes as StoreSizes } from "../../kernel/tables/store.ts"
import { newStat, OpenFlag, ROOT_INO } from "../../kernel/tables/files.ts"
import { SharedStore } from "../kernel/core.ts"
import type { SharedDisk } from "../../store/disk/disk.ts"
import type { DiskFile } from "../../store/disk/disk-file.ts"
import { openVolume } from "../../store/disk/volume.ts"

const DISK = 9
const PROGRAMS = 1

export interface Mounted {
  readonly store: SharedStore
  readonly disk: SharedDisk
}
/** The volume in `file` as a new page has it, with the disk Worker's part in the same thread. */
export function mounted(file: DiskFile, sizes: StoreSizes): Mounted {
  const at = layoutOf(sizes)
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, DISK, file)
  const store = new SharedStore(memory, at, PROGRAMS)
  store.onSync = () => disk.commit()
  store.loader = disk.loader
  return { store, disk }
}

const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
const NEW_MODE = 0o644

/** Writes a file of so many pages with one value in every byte. Answers the number of bytes, or the error below 0. */
export function put(store: SharedStore, path: string, value: number, pages = 1): number {
  const handle = store.open(ROOT_INO, path, NEW, NEW_MODE)
  if (handle < 0) return handle
  const wrote = store.write(handle, new Uint8Array(pages * PAGE).fill(value), 0)
  store.close(handle)
  return wrote
}
/** The value in every byte, the error below 0, or `NaN` when the bytes differ. */
export function valueOf(store: SharedStore, path: string): number {
  const handle = store.open(ROOT_INO, path, OpenFlag.READ, 0)
  if (handle < 0) return handle
  const into = new Uint8Array(store.size(handle))
  const count = store.read(handle, into, 0)
  store.close(handle)
  const [first = NaN] = into
  return count === into.length && into.every((byte) => byte === first) ? first : NaN
}
/** The size of a file, or the error below 0. */
export function sizeOf(store: SharedStore, path: string): number {
  const stat = newStat()
  const errno = store.stat(ROOT_INO, path, true, stat)
  return errno < 0 ? errno : stat.size
}
