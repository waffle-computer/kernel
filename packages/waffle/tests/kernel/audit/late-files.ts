/** The identity and pending contents that a fill request must find in the inode table. */
import { COMPUTED, fileAt, FileType, FIRST_VOLUME, InodeField as I, TYPE_SHIFT } from "../core.ts"
import type { Tables } from "./tables.ts"

type Store = Pick<Tables, "w" | "at">

/** The first volume has positive file numbers. A mounted volume uses their negatives. */
export function fillIdentity({ w, at }: Store, row: number): number {
  const file = fileAt(w, at, row)
  return w[at.inode + row * I.WORDS + I.VOLUME] === FIRST_VOLUME ? file : -file
}

/** A directory or a link can use the same word for something else. */
export function awaitsContents({ w, at }: Store, row: number): boolean {
  if (row >= COMPUTED) return false
  const base = at.inode + row * I.WORDS
  return w[base + I.MODE]! >>> TYPE_SHIFT === FileType.FILE && w[base + I.AUX] !== 0
}
