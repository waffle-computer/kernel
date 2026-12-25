/** Files with one value in every byte. Workers use this too, and those can't have anything from `bun:test`. */
import { newStat, OpenFlag, PAGE, ROOT_INO } from "../kernel/core.ts"
import type { Programs } from "./programs.ts"

const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
const NEW_MODE = 0o644

/** Writes a file of so many pages with one value in every byte. Answers the number of bytes, or the error below 0. */
export function put(store: Programs, path: string, value: number, pages = 1): number {
  const handle = store.open(ROOT_INO, path, NEW, NEW_MODE)
  if (handle < 0) return handle
  const wrote = store.write(handle, new Uint8Array(pages * PAGE).fill(value), 0)
  store.close(handle)
  return wrote
}
/** The value in every byte, the error below 0, or `NaN` when the bytes differ. */
export function valueOf(store: Programs, path: string): number {
  const handle = store.open(ROOT_INO, path, OpenFlag.READ, 0)
  if (handle < 0) return handle
  const into = new Uint8Array(store.size(handle))
  const count = store.read(handle, into, 0)
  store.close(handle)
  const [first = NaN] = into
  return count === into.length && into.every((byte) => byte === first) ? first : NaN
}
/** The size of a file, or the error below 0. */
export function sizeOf(store: Programs, path: string): number {
  const stat = newStat()
  const errno = store.stat(ROOT_INO, path, true, stat)
  return errno < 0 ? errno : stat.size
}
