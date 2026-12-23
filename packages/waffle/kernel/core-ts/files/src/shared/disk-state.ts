import { Errno, ROOT_INO } from "../store.ts"
import { END, Head, InodeField as I, type Layout, LoadField, LoadState, LOCK_NUMBER } from "./layout.ts"
import { freeFor } from "./lock.ts"
import { settle } from "./undo.ts"

/** Programs have changed something since the last commit. */
export function isDirty(w: Int32Array): boolean {
  return Atomics.load(w, Head.DIRTY_INODES) !== END || Atomics.load(w, Head.DIRTY_DENTRIES) !== END || Atomics.load(w, Head.DIRTY_PAGES) !== END
}
/**
 * Everything that was changed is on the disk. A name that the last save could not write is in no list any more, and then
 * only the error says so. Whoever asks while others may change something has the lock.
 */
export function isSaved(w: Int32Array): boolean {
  return Atomics.load(w, Head.SYNC_ERRNO) === 0 && Atomics.load(w, Head.COMMITTING) === 0 && !isDirty(w)
}

/** Nothing will be saved any more. As today, that is final: nobody can say what reached the disk. */
export function failForGood(w: Int32Array): void {
  Atomics.store(w, Head.FAILED, 1)
  Atomics.store(w, Head.SYNC_ERRNO, Errno.IO)
  Atomics.store(w, Head.FULL, Errno.IO)
}

/**
 * The disk Worker is proven gone, or says so itself with its last breath. Whoever waits for it gets an error now, and
 * so does every later sync, write, new file or fetched page. What is in memory can still be read. Takes no lock, so
 * a page can call it.
 */
export function loseDisk(w: Int32Array, at: Layout, disk: number): void {
  failForGood(w)
  Atomics.store(w, Head.DISK_GONE, 1)
  // Nobody else takes the lock from it: it is never told to stop, and its number never belongs to another Worker.
  if ((Atomics.load(w, Head.LOCK) & LOCK_NUMBER) === disk) {
    settle(new Int32Array(w.buffer), at)
    openToReaders(w, at)
    Atomics.store(w, Head.AT_WORK, 0)
    freeFor(w, disk)
  }
  // The new value ends every wait that began before the mark above could be seen.
  Atomics.store(w, Head.SYNC_DONE, Atomics.load(w, Head.SYNC_WANT))
  Atomics.notify(w, Head.SYNC_DONE)
  for (let load = Head.LOADS; load < at.undo; load += LoadField.WORDS) failLoad(w, load)
}

/**
 * It died holding the lock. It keeps no undo log for files and names, because every step it makes there leaves something
 * that can be read. So nothing needs to be put back, but readers must not wait for the end of that change.
 */
function openToReaders(w: Int32Array, at: Layout): void {
  for (const seq of [Head.NAMES, Head.MOVED]) if ((w[seq]! & 1) !== 0) Atomics.store(w, seq, w[seq]! + 1)
  for (let ino = ROOT_INO; ino < w[Head.INODE_HIGH]!; ino++) {
    const seq = at.inode + ino * I.WORDS + I.SEQ
    if ((w[seq]! & 1) !== 0) Atomics.store(w, seq, w[seq]! + 1)
  }
}

function failLoad(w: Int32Array, at: number): void {
  if (Atomics.load(w, at + LoadField.STATE) !== LoadState.ASKED) return
  w[at + LoadField.ERRNO] = -Errno.IO
  Atomics.store(w, at + LoadField.STATE, LoadState.DONE)
  Atomics.notify(w, at + LoadField.STATE)
}
