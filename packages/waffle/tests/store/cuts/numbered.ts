/** Files of one page with a number of their own in it, so that a test knows which write it finds. */
import { OpenFlag } from "../../../kernel/tables/files.ts"
import { PAGE } from "../../../kernel/tables/store.ts"
import type { Mounted } from "../mounted.ts"
import type { Programs } from "../programs.ts"

const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
const NEW_MODE = 0o644
/** What a file has that nobody wrote like this. */
const OTHERWISE = 1 << 30

let last = 0
/** The number that went into the file, or the error below 0. */
export function putNumber(store: Programs, path: string): number {
  const handle = store.open(path, NEW, NEW_MODE)
  if (handle < 0) return handle
  const words = new Int32Array(PAGE / 4).fill(++last)
  const wrote = store.write(handle, new Uint8Array(words.buffer), 0)
  store.close(handle)
  return wrote === PAGE ? last : Math.min(wrote, -1)
}
/** The number in a file, or the error below 0, also that of the read. */
export function numberIn(store: Programs, path: string): number {
  const handle = store.open(path, OpenFlag.READ, 0)
  if (handle < 0) return handle
  const into = new Uint8Array(PAGE)
  const count = store.read(handle, into, 0)
  store.close(handle)
  if (count < 0) return count
  const words = new Int32Array(into.buffer)
  return count === PAGE && words.every((word) => word === words[0]) ? words[0]! : OTHERWISE
}

/** What each file has. */
export type Numbers = ReadonlyMap<string, number>
export const numbersIn = ({ store }: Mounted, paths: Iterable<string>): Numbers =>
  new Map(Array.from(paths, (path) => [path, numberIn(store, path)]))
