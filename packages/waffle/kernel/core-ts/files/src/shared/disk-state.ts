import { Errno, ROOT_INO } from "../store.ts"
import { END, FIRST_VOLUME, Head, InodeField as I, type Layout, LoadField, LoadState, LOCK_NUMBER, ModeFlag, MountField } from "./layout.ts"
import { freeFor } from "./lock.ts"
import { type MemoryCount, mostInMemory, mountRow } from "./mounts.ts"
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
/** Something has happened after which the file may not be the site's any more, and the disk Worker hasn't looked yet. */
export function isInDoubt(w: Int32Array): boolean {
  return Atomics.load(w, Head.DOUBTS_SETTLED) !== Atomics.load(w, Head.FILE_DOUBTS)
}

/** Where a file is. The last four hold no files with names, and have no room. */
export enum RoomKind { DISK = 0, MEMORY = 1, COMPUTED = 2, PIPES = 3, SOCKETS = 4, TERMINALS = 5, OTHER = 6 }
/**
 * In blocks of a page: how many there are, how many nothing uses, and how many programs can still fill. `files` and `freeFiles`
 * are the same for files, or 0 where their number has no limit of its own.
 */
export interface Room { kind: RoomKind; blocks: number; free: number; available: number; files: number; freeFiles: number }
/** The room that a volume has. What programs have changed and nobody has saved yet takes its room already. */
export function roomOf(w: Int32Array, at: Layout, volume: number, out: Room): void {
  out.files = out.freeFiles = 0
  if (volume !== FIRST_VOLUME) {
    const row = mountRow(volume)
    const isComputed = (w[at.inode + w[row + MountField.ROOT]! * I.WORDS + I.MODE]! & ModeFlag.NAMES_COMPUTED) !== 0
    out.kind = isComputed ? RoomKind.COMPUTED : RoomKind.MEMORY
    out.blocks = out.free = out.available = 0
    if (isComputed) return
    // All volumes in memory have a limit together too.
    const left = [row, mountRow(FIRST_VOLUME)].map((each) => w[each + MountField.LIMIT]! - w[each + MountField.PAGES]!)
    out.blocks = w[row + MountField.LIMIT]!
    out.free = out.available = Math.max(0, Math.min(...left))
    if (Atomics.load(w, Head.DURABLE) !== 0) countFiles(w, at, out)
    return
  }
  if (Atomics.load(w, Head.DURABLE) === 0) {
    out.kind = RoomKind.MEMORY
    out.blocks = at.pages
    out.free = out.available = Atomics.load(w, Head.PAGES_LEFT)
    return
  }
  out.kind = RoomKind.DISK
  out.blocks = Atomics.load(w, Head.DISK_BLOCKS)
  // The three are not written at once, so they may not fit each other for a moment.
  const free = Math.min(out.blocks, Atomics.load(w, Head.DISK_FREE)) - Atomics.load(w, Head.DIRTY_PAGE_COUNT)
  out.free = Math.max(0, free)
  out.available = Math.min(out.free, Atomics.load(w, Head.DISK_AVAILABLE))
}

/** All volumes in memory together. A file needs an inode and at least one slot for its name. */
function countFiles(w: Int32Array, at: Layout, out: Room): void {
  const leftOf = (count: MemoryCount): number => mostInMemory(at, count) - Atomics.load(w, count)
  out.files = mostInMemory(at, Head.MEMORY_INODES)
  out.freeFiles = Math.max(0, Math.min(leftOf(Head.MEMORY_INODES), leftOf(Head.MEMORY_SLOTS)))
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
