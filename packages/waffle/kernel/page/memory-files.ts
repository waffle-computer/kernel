/**
 * The page's side of files that are only in memory, for a page without a volume. They are in an ordinary volume whose file is
 * in the disk Worker's own memory. So names and contents leave the shared memory as they do for a disk. Most pages never need
 * that Worker, so it starts when the shared memory runs low. Until it is there, everything counts as changed, and whoever
 * needs room waits as for a slow disk.
 */
import { letGo } from "../../store/disk/disk-hold.ts"
import {
  DiskState,
  Durable,
  FIRST_VOLUME,
  Head,
  type Layout,
  LoadField,
  LoadState,
  MEMORY_PAGES,
  MountField,
} from "../tables/store.ts"
import { formatFiles } from "../core.ts"
import { Errno } from "../tables/files.ts"
import { mountRow } from "../tables/mounts.ts"
import { changeOrLook } from "../events/page-waits.ts"

/** WebKit loses some wake-ups. The first one comes long before the last page is gone, so this need not be often. */
const LOOK_MS = 1000
/** Whether a pause after a Worker that could not begin is over. */
const PAUSE_LOOK_MS = 100

/**
 * As many whole parts of the Worker's file as a word of the tables can count in pages. A larger budget says only that there shall
 * be no limit.
 */
const MOST_PAGES = 0x7fffff00

/** How many pages all files in memory may have together. */
export const memoryLimit = ({ memoryPages = MEMORY_PAGES }): number =>
  Math.min(memoryPages, MOST_PAGES)

/** Makes an empty file system. All files, also those of mounted volumes, may have `pages` pages. Before anybody else sees the memory. */
export function formatInMemory(memory: SharedArrayBuffer, at: Layout, pages: number): void {
  formatFiles(memory, at, Durable.WORKER)
  const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  // The Worker keeps these up to date once it is there.
  w[Head.DISK_BLOCKS] = w[Head.DISK_FREE] = w[Head.DISK_AVAILABLE] = pages
  w[mountRow(FIRST_VOLUME) + MountField.LIMIT] = pages
}

/** How the page starts its disk Worker. */
export interface Starter<T> {
  /** `undefined` when none could begin. Then nothing is lost: all files are still in shared memory. */
  start(): Promise<T | undefined>
  /** Not in the pause after one that could not begin, as when its script did not load. */
  isPossible(): boolean
  /** Tells programs to look at the answers that they wait for. */
  wake(): Promise<void>
}
/**
 * Starts the Worker once it is needed, and again as long as none could begin. In between there is only as much room as the shared
 * memory has. Rejects when `signal` ends it, or when a Worker has begun and failed. The signal tells a Worker that is there to let
 * go of its file, but doesn't end it.
 */
export async function startWhenNeeded<T>(
  w: Int32Array,
  at: Layout,
  signal: AbortSignal,
  starter: Starter<T>,
): Promise<T> {
  signal.addEventListener("abort", () => letGo(w), { once: true })
  for (;;) {
    await untilNeeded(w, at, signal)
    signal.throwIfAborted()
    const started = await starter.start()
    if (started) return started
    while (!signal.aborted && !starter.isPossible()) {
      const wake = Atomics.load(w, Head.DISK_WAKE)
      if (refuseRoom(w, at)) await starter.wake()
      await changeOrLook(w, Head.DISK_WAKE, wake, PAUSE_LOOK_MS)
    }
  }
}
/** Resolves when the shared memory runs low or somebody waits for the Worker, or `signal` ends the wait. */
async function untilNeeded(w: Int32Array, at: Layout, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    const wake = Atomics.load(w, Head.DISK_WAKE)
    // In this order: whoever changes too much after the look finds a sleeper, and wakes it.
    Atomics.store(w, Head.DISK_IDLE, DiskState.GATHERING)
    if (isLow(w, at) || questions(w, at).length > 0 || isSaveAsked(w)) return
    await changeOrLook(w, Head.DISK_WAKE, wake, LOOK_MS)
  }
}
/** The same share of changed pages, and of free ones, at which a disk Worker is woken. */
const isLow = (w: Int32Array, { pages }: Layout): boolean =>
  w[Head.DIRTY_PAGE_COUNT]! > pages >> 2 || Atomics.load(w, Head.PAGES_LEFT) < pages >> 2
/** The rows of those who wait for the Worker. Whoever finds a table full asks too, also while there are pages enough. */
function questions(w: Int32Array, at: Layout): number[] {
  const rows: number[] = []
  for (let row = Head.LOADS; row < at.undo; row += LoadField.WORDS)
    if (Atomics.load(w, row + LoadField.STATE) === LoadState.ASKED) rows.push(row)
  return rows
}
/** Nothing here is saved for good. But only a save shows how much room there is again after a deletion. */
const isSaveAsked = (w: Int32Array): boolean =>
  Atomics.load(w, Head.SYNC_WANT) !== Atomics.load(w, Head.SYNC_DONE)
/** Without a Worker nothing leaves shared memory, so all who wait want room. True when there was somebody. */
function refuseRoom(w: Int32Array, at: Layout): boolean {
  const rows = questions(w, at)
  for (const row of rows) {
    w[row + LoadField.ERRNO] = -Errno.NOSPC
    Atomics.store(w, row + LoadField.STATE, LoadState.DONE)
    Atomics.notify(w, row + LoadField.STATE)
  }
  return refuseSave(w) || rows.length > 0
}
function refuseSave(w: Int32Array): boolean {
  if (!isSaveAsked(w)) return false
  const want = Atomics.load(w, Head.SYNC_WANT)
  Atomics.store(w, Head.SYNC_ERRNO, Errno.NOSPC)
  Atomics.store(w, Head.SYNC_DONE, want)
  Atomics.notify(w, Head.SYNC_DONE)
  return true
}
