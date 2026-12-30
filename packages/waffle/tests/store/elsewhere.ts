/** Files whose contents are not in the store. It has their size, and something that stands for what they are. */
import { Making } from "../../kernel/core/making.ts"
import { DentryField, InodeField as I, OverflowField } from "../../kernel/tables/store.ts"
import { FileType, SOURCE_WORDS, Errno as StoreErrno } from "../../kernel/tables/files.ts"
import { MORE, type SharedStore } from "../kernel/core.ts"
import type { Programs } from "./programs.ts"

const { LATER } = Making
const PLAIN_MODE = 0o644
const PROGRAM_MODE = 0o755

/** A file whose contents the page brings when they are first wanted. One that is there stays as it is. 0 or a negative errno. */
export const pend = (store: Programs, path: string, source: Int32Array, size: number): number =>
  store.make({ kind: LATER, path, mode: PLAIN_MODE, source, size })
/** A program of the system. An older one becomes this one, as long as nobody else has written to it. */
export const imageFile = (
  store: Programs,
  path: string,
  source: Int32Array,
  size: number,
): number => store.make({ kind: LATER, path, mode: PROGRAM_MODE, source, size, isOfImage: true })
/** What stands for the contents of the file in this row, or nothing when they are in the store. */
export function sourceOf(
  { w, at }: Pick<Programs, "w" | "at">,
  row: number,
): Int32Array | undefined {
  const inode = at.inode + row * I.WORDS
  const slot = w[inode + I.AUX]!
  if (w[inode + I.MODE]! >>> 16 !== FileType.FILE || slot === 0) return undefined
  const from = at.dentry + slot * DentryField.WORDS + OverflowField.NAME
  return w.slice(from, from + SOURCE_WORDS)
}
