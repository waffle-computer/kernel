/** As much of the file tables as the disk Worker's loop and its page look at. */
import { Head } from "../../../kernel/core.ts"
import { END } from "../../../kernel/core-ts/files/src/shared/layout.ts"

const LISTS = [Head.DIRTY_INODES, Head.DIRTY_DENTRIES, Head.DIRTY_PAGES] as const
/** Any row will do. */
const ROW = 1

export function format(w: Int32Array): void {
  for (const list of LISTS) w[list] = END
}
/** Something has changed that is not saved yet. */
export function change(w: Int32Array): void {
  Atomics.store(w, Head.DIRTY_INODES, ROW)
  Atomics.add(w, Head.CHANGES, 1)
  Atomics.add(w, Head.DISK_WAKE, 1)
  Atomics.notify(w, Head.DISK_WAKE)
}
/** Answers how many changes there have been. */
export function saved(w: Int32Array): number {
  Atomics.store(w, Head.DIRTY_INODES, END)
  return Atomics.load(w, Head.CHANGES)
}
