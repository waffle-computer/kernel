/** Whether anything would be lost if a store's memory went now. */
import { END, FIRST_VOLUME, Head, InodeField, type Layout } from "../../kernel/tables/store.ts"
import { filesWithUnsavedParts } from "../../kernel/tables/part-rows.ts"
import { settledNsAt } from "../time.ts"
import { Failed, Flag, NO_ERROR } from "./head-values.ts"
import { onlyBelow } from "./only-below.ts"

/** In `InodeField.DIRTY`: the list of changed inodes doesn't have this one. */
const NOT_LISTED = 0
/** In `InodeField.NLINK`: a file that is gone with whoever has it open. */
const NAMELESS = 0
/** Head.MOVED is odd while a name can disappear. */
const MOVING = 1

/** The memory of a store, and where its tables are. */
export interface StoreWords {
  readonly w: Int32Array
  readonly at: Layout
}

/**
 * Programs have changed something that the disk doesn't have. It is in the files, or in a mapped file only in the buffer that its programs
 * share.
 *
 * Every write changes its file, and every change of a name its directory, so the list of inodes shows all of it. But a list that isn't
 * empty doesn't say yet that something is lost: deleted files are freed in steps after the save that has the deletion, and each step is a
 * change too. So a file without a name doesn't count, because it is gone with its programs.
 *
 * It takes no lock. While programs or a save go on, the answer is that of one moment or of the next. What is unsaved stays so at each
 * step of the changes that follow: a change that takes a file's last name puts the directory into the list first, and whoever copies a
 * buffer puts the bytes into the file before the buffer has nothing more. So the buffers come before the list.
 *
 * A save takes everything out of the list, and what programs change meanwhile comes into it again, or into a buffer. So "nothing" is only
 * said when no save has touched the list during the look. A save says that it goes on before it touches the list, and counts itself
 * before it says that it is over. So the look sees one that ends in the middle of it, begins there or does both.
 */
export const hasUnsaved = (store: StoreWords): boolean => isUnsaved(store, true)
/** The same without the buffers. */
export const hasUnsavedInFiles = (store: StoreWords): boolean => isUnsaved(store, false)

function isUnsaved(store: StoreWords, countsBuffers: boolean): boolean {
  const { w } = store
  for (;;) {
    const saves = Atomics.load(w, Head.COMMITS)
    if (isOnItsWay(w)) return true
    if (countsBuffers && filesWithUnsavedParts(store).length > 0) return true
    const first = Atomics.load(w, Head.DIRTY_INODES)
    if (isAnyNamed(store, first)) return true
    // Another one in front can be the directory of a file that has just lost its name.
    const isSameList = Atomics.load(w, Head.DIRTY_INODES) === first
    // A save that was refused still says that it goes on when the mount is over.
    if (isSaveOpen(w)) return true
    if (isSameList && Atomics.load(w, Head.COMMITS) === saves) return false
  }
}
/** Whether any file in the list from `first` on has a name. */
function isAnyNamed({ w, at }: StoreWords, first: number): boolean {
  let ino = first
  for (let left = at.inodes; ino !== END; left--) {
    const inode = at.inode + ino * InodeField.WORDS
    // A list with more than there are is being changed just now.
    if (left === 0 || Atomics.load(w, inode + InodeField.NLINK) !== NAMELESS) return true
    ino = Atomics.load(w, inode + InodeField.DIRTY)
  }
  return false
}
/** A save goes on, or the disk has refused it. */
const isOnItsWay = (w: Int32Array): boolean => Atomics.load(w, Head.COMMITTING) !== Flag.DOWN
/** Asked after `isOnItsWay`: a save whose flush fails says this before it says that it is over. */
const isCommitInDoubt = (w: Int32Array): boolean =>
  Atomics.load(w, Head.FAILED) === (Failed.IN_DOUBT as number)
/** The disk may not have what a save has taken out of the list. Only the disk Worker changes the answer. */
const isSaveOpen = (w: Int32Array): boolean => isOnItsWay(w) || isCommitInDoubt(w)
/** What the list doesn't show: a save that isn't over, or bytes that only a buffer has. Whoever needs the list as well asks this first. */
export const isUnsavedUnlisted = (store: StoreWords): boolean =>
  isSaveOpen(store.w) || filesWithUnsavedParts(store).length > 0

/** A mapped file has bytes that none of its pages has. `emptied` doesn't count, as in `lastChange`. No time of the file says this. */
export function hasUnsavedInBuffers(store: StoreWords, emptied: string): boolean {
  const files = filesWithUnsavedParts(store)
  if (files.length === 0) return false
  const isThrownAway = onlyBelow(store, emptied)
  return files.some((ino) => !isThrownAway(ino))
}

/** Nothing is unsaved, and the disk has refused nothing. A name that the last save could not write is in no list any more. */
export const isAllKept = (store: StoreWords): boolean =>
  Atomics.load(store.w, Head.SYNC_ERRNO) === NO_ERROR && !hasUnsaved(store)

export interface LastChange {
  /** In nanoseconds since 1970, and 0 when there is none. No two changes have the same. */
  readonly time: bigint
  /** The time of the latest change that the disk is known to have. */
  readonly saved: bigint
  /**
   * The time that the volume would have if a save took everything now that isn't `saved`. `emptied` counts too, and so does a file that is
   * open without a name. Whoever else writes to the volume gives it another one.
   */
  readonly onceSaved: bigint
  /** A commit has it, but a flush has failed for good. Whoever opens the volume next sees whether the disk has that commit. */
  readonly mayBeThere: boolean
}
/**
 * The latest change of a file or directory that has a name in the saved volume. Each one is later than all before it, whatever the
 * computer's clock says, and a name that goes away changes its directory. A save takes all changes that there are. So the volume
 * has all of them exactly when its own latest one is not earlier than this, see `Index.latest`.
 *
 * What is only below the folder `emptied` of the top directory doesn't count, because the next start throws it away.
 *
 * It takes no lock, as `hasUnsaved`. A change that goes on meanwhile may count or not, and so may a save.
 */
export function lastChange(store: StoreWords, emptied: string): LastChange {
  const { w, at } = store
  const moved = Atomics.load(w, Head.MOVED)
  const isThrownAway = onlyBelow(store, emptied)
  let time = 0n
  let onceSaved = 0n
  let isDirty = false
  for (let ino = 0; ino < at.inodes; ino++) {
    const inode = at.inode + ino * InodeField.WORDS
    if (w[inode + InodeField.MODE] === 0 || w[inode + InodeField.VOLUME] !== FIRST_VOLUME) continue
    const changed = settledNsAt(w, inode + InodeField.CTIME)
    if (changed > onceSaved) onceSaved = changed
    if (changed <= time || w[inode + InodeField.NLINK] === 0 || isThrownAway(ino)) continue
    time = changed
    isDirty = Atomics.load(w, inode + InodeField.DIRTY) !== NOT_LISTED
  }
  // An unlink can come after we read the directory but before either link check, or even free the file's row.
  // The page cannot wait for stable names. In doubt, note the store's latest change, even if it was temporary.
  if ((moved & MOVING) !== 0 || Atomics.load(w, Head.MOVED) !== moved) {
    time = settledNsAt(w, Head.LATEST)
    onceSaved = time
    isDirty = true
  }
  return {
    time,
    // Asked last, so that a save which ends meanwhile counts.
    saved: settledNsAt(w, Head.LATEST_SAVED),
    onceSaved,
    mayBeThere: !isDirty && isCommitInDoubt(w),
  }
}
