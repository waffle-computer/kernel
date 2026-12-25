/** Whether anything would be lost if a store's memory went now. */
import { END, Head, InodeField, type Layout } from "../../kernel/core.ts"
import { Flag, NO_ERROR } from "./head-values.ts"

/** The memory of a store, and where its tables are. */
export interface StoreWords {
  readonly w: Int32Array
  readonly at: Layout
}

/**
 * Programs have changed something that the disk doesn't have. Every write changes its file, and every change of a name its
 * directory, so the list of inodes shows all of it. But a list that isn't empty doesn't say yet that something is lost: deleted
 * files are freed in steps after the save that has the deletion, and each step is a change too. So a file without a name doesn't
 * count, because it is gone with its programs.
 *
 * It takes no lock. While programs or a save go on, the answer is that of one moment or of the next.
 */
export function hasUnsaved({ w, at }: StoreWords): boolean {
  let ino = Atomics.load(w, Head.DIRTY_INODES)
  for (let left = at.inodes; ino !== END; left--) {
    const inode = at.inode + ino * InodeField.WORDS
    // A list with more than there are is being changed just now.
    if (left === 0 || w[inode + InodeField.NLINK] !== 0) return true
    ino = Atomics.load(w, inode + InodeField.DIRTY)
  }
  // Last, because a save says that it goes on before it empties the list. One that failed still says so when the mount is over.
  return Atomics.load(w, Head.COMMITTING) !== Flag.DOWN
}

/** Nothing is unsaved, and the disk has refused nothing. A name that the last save could not write is in no list any more. */
export const isAllKept = (store: StoreWords): boolean =>
  Atomics.load(store.w, Head.SYNC_ERRNO) === NO_ERROR && !hasUnsaved(store)
