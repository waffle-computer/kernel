/** Whether anything would be lost if a store's memory went now. */
import { END, Head, InodeField, type Layout, PageField, PageState } from "../../kernel/core.ts"
import { Flag, NO_ERROR } from "./head-values.ts"

/** The memory of a store, and where its tables are. */
export interface StoreWords {
  readonly w: Int32Array
  readonly at: Layout
}

/**
 * Programs have changed something that the disk doesn't have. A list that isn't empty doesn't say that yet. Deleted files are
 * freed in steps after the save that has the deletion, and each step is a change too. So a file without a name doesn't count:
 * it is gone with its programs, and the name that it lost is in a list of its own until that is saved.
 *
 * It takes no lock. While programs or a save go on, the answer is that of one moment or of the next.
 */
export function hasUnsaved({ w, at }: StoreWords): boolean {
  const inode = (ino: number): number => at.inode + ino * InodeField.WORDS
  const page = (number: number): number => at.pageTable + number * PageField.WORDS
  const hasName = (ino: number): boolean => w[inode(ino) + InodeField.NLINK] !== 0
  const isKept = (number: number): boolean =>
    (w[page(number) + PageField.STATE]! & PageState.DROPPED) === 0 &&
    hasName(w[page(number) + PageField.INODE]!)
  return (
    Atomics.load(w, Head.DIRTY_DENTRIES) !== END ||
    someIn(w, Head.DIRTY_INODES, at.inodes, (ino) => inode(ino) + InodeField.DIRTY, hasName) ||
    someIn(w, Head.DIRTY_PAGES, at.pages, (number) => page(number) + PageField.NEXT, isKept) ||
    // Last, because a save says that it goes on before it empties the lists.
    Atomics.load(w, Head.COMMITTING) !== Flag.DOWN
  )
}
/** One of the rows in this list `counts`. A list with more than `most` is being changed just now, and that counts as well. */
function someIn(
  w: Int32Array,
  list: Head,
  most: number,
  next: (row: number) => number,
  counts: (row: number) => boolean,
): boolean {
  let row = Atomics.load(w, list)
  for (let left = most; row !== END; left--) {
    if (left === 0 || counts(row)) return true
    row = Atomics.load(w, next(row))
  }
  return false
}

/** Nothing is unsaved, and the disk has refused nothing. A name that the last save could not write is in no list any more. */
export const isAllKept = (store: StoreWords): boolean =>
  Atomics.load(store.w, Head.SYNC_ERRNO) === NO_ERROR && !hasUnsaved(store)
