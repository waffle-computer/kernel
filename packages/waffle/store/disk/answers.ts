import { Failed, Flag, NO_ERROR } from "./head-values.ts"
import { NO_HOLDER } from "../../kernel/tables/lock.ts"
import { Errno, ROOT_INO } from "../../kernel/tables/files.ts"
import {
  Head,
  InodeField as I,
  type Layout,
  LoadField,
  LoadState,
  LOCK_NUMBER,
} from "../../kernel/tables/store.ts"
import { freeFor } from "../../kernel/tables/shared-lock.ts"
import { settle } from "../../kernel/tables/undo.ts"

/** What programs hear of how saving goes. */
export class Answers {
  /** Why the last save did not succeed, or 0. */
  private errno: number = NO_ERROR
  /** The browser may only have ended the file. Until it was asked, no program is told that a write was refused. */
  private isUntold = false
  constructor(private readonly w: Int32Array) {}

  /** The disk did not take a commit, or has no room for more. */
  get isRefusing(): boolean {
    return this.w[Head.FULL] !== 0 && this.w[Head.FAILED] === 0
  }
  /** Why the last save did not succeed, or why none will any more. 0 when nothing is wrong. Programs hear of it from `tell`. */
  get refusal(): number {
    return this.w[Head.FAILED] === 0 ? this.errno : this.w[Head.SYNC_ERRNO]!
  }
  /** The disk did not take the last save, so nothing is written before the next try. */
  get isRefused(): boolean {
    return this.refusal !== NO_ERROR
  }

  saved(): void {
    this.errno = NO_ERROR
  }
  refused(errno: number): void {
    this.errno = errno
    this.isUntold = true
  }

  /** Let calls that add something fail with `errno`, or go on. `canHelp`: blocks only wait to be free. */
  refuse(errno: number, canHelp: boolean): void {
    const { w } = this
    // A disk that has failed for good says that, and not that it is full.
    if (w[Head.FAILED] !== 0) return
    // As long as something only waits to be free, whoever wants to write has to ask, and gets it flushed.
    const canAsk = errno === Errno.NOSPC && canHelp
    w[Head.FULL_AT] = Atomics.load(w, Head.CHANGES) - (canAsk ? 1 : 0)
    Atomics.store(w, Head.FULL, errno)
  }

  /**
   * With nothing changed, a sync answers by itself, unless it is told here that something is still on its way. A call that
   * finds the disk full does the same.
   */
  tellClean(isWritten: boolean): void {
    const isClean = isWritten && !this.isUntold
    Atomics.store(this.w, Head.COMMITTING, isClean ? Flag.DOWN : Flag.UP)
  }

  /** Tell every sync up to number `want` how the last save went. Before it says that a write was refused, the browser was asked. */
  tell(want: number, isWritten: boolean, unsaved: number = NO_ERROR): number {
    const { w } = this
    const errno = this.errno || unsaved
    const isWaitedFor = want !== Atomics.load(w, Head.SYNC_DONE)
    // A program may not have read yet that its own sync went well. It must not hear of a later save that no sync asked for.
    if (w[Head.FAILED] === 0 && (isWaitedFor || errno === NO_ERROR))
      Atomics.store(w, Head.SYNC_ERRNO, errno)
    this.isUntold = false
    this.tellClean(isWritten)
    Atomics.store(w, Head.SYNC_DONE, want)
    Atomics.notify(w, Head.SYNC_DONE)
    return 0 - this.refusal
  }
}

/** Nothing will be saved any more. As today, that is final: nobody can say what reached the disk. What `FAILED` says already stays. */
export function failForGood(w: Int32Array): void {
  Atomics.compareExchange(w, Head.FAILED, Failed.NO, Failed.YES)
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
  Atomics.store(w, Head.DISK_GONE, Flag.UP)
  // Nobody else takes the lock from it: it is never told to stop, and its number never belongs to another Worker.
  if ((Atomics.load(w, Head.LOCK) & LOCK_NUMBER) === disk) {
    settle(new Int32Array(w.buffer), at)
    openToReaders(w, at)
    Atomics.store(w, Head.AT_WORK, NO_HOLDER)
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
  for (const seq of [Head.NAMES, Head.MOVED])
    if ((w[seq]! & 1) !== 0) Atomics.store(w, seq, w[seq]! + 1)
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
