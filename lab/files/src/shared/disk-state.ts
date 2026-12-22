import { Errno, ROOT_INO } from "../store.ts"
import { Head, InodeField as I, type Layout, LoadField, LoadState } from "./layout.ts"

/** How the last commit went: 0, or -errno. A failed flush or a lost disk Worker is final, a full disk is not. */
export function diskErrno(w: Int32Array): number {
  if (Atomics.load(w, Head.SYNC_ERRNO) !== 0) return -Errno.IO
  return 0 - Atomics.load(w, Head.FULL)
}

/**
 * The disk Worker is proven gone, or says so itself with its last breath. Whoever waits for it gets an error now, and
 * so does every later sync, write, new file or fetched page. What is in memory can still be read. Takes no lock, so
 * a page can call it.
 */
export function loseDisk(w: Int32Array, at: Layout, disk: number): void {
  Atomics.store(w, Head.SYNC_ERRNO, 1)
  Atomics.store(w, Head.DISK_GONE, 1)
  if (Atomics.load(w, Head.LOCK) === disk) {
    closeSequences(w, at)
    Atomics.store(w, Head.LOCK, 0)
    Atomics.notify(w, Head.LOCK, 1)
  }
  // The new value ends every wait that began before the mark above could be seen.
  Atomics.store(w, Head.SYNC_DONE, Atomics.load(w, Head.SYNC_WANT))
  Atomics.notify(w, Head.SYNC_DONE)
  for (let load = Head.LOADS; load < Head.WORDS; load += LoadField.WORDS) failLoad(w, load)
}

/**
 * It died holding the lock. It keeps no undo log, because it only ever makes one word of a file's map visible at a
 * time. So nothing needs to be put back, but readers must not wait for the end of that change.
 */
function closeSequences(w: Int32Array, at: Layout): void {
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
