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
  MountField,
  SharedStore,
  mountRow,
} from "../core.ts"
import { changeOrLook } from "../events/page-waits.ts"

/** WebKit loses some wake-ups. The first one comes long before the last page is gone, so this need not be often. */
const LOOK_MS = 1000

/** Makes an empty file system. Its mounted volumes may have `pages` pages altogether. Before anybody else sees the memory. */
export function formatInMemory(memory: SharedArrayBuffer, at: Layout, pages: number): void {
  SharedStore.format(memory, at, false)
  const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  w[Head.DURABLE] = Durable.WORKER
  // The Worker keeps these up to date once it is there.
  w[Head.DISK_BLOCKS] = w[Head.DISK_FREE] = w[Head.DISK_AVAILABLE] = pages
  w[mountRow(FIRST_VOLUME) + MountField.LIMIT]! += pages
}

/**
 * Resolves when the shared memory runs low or somebody waits for the Worker, or `signal` ends the wait. That one ends the
 * Worker too later, also while it starts.
 */
export async function untilNeeded(w: Int32Array, at: Layout, signal: AbortSignal): Promise<void> {
  signal.addEventListener("abort", () => letGo(w), { once: true })
  while (!signal.aborted) {
    const wake = Atomics.load(w, Head.DISK_WAKE)
    // In this order: whoever changes too much after the look finds a sleeper, and wakes it.
    Atomics.store(w, Head.DISK_IDLE, DiskState.GATHERING)
    if (isLow(w, at) || isAsked(w, at)) return
    await changeOrLook(w, Head.DISK_WAKE, wake, LOOK_MS)
  }
}
/** The same share of changed pages, and of free ones, at which a disk Worker is woken. */
const isLow = (w: Int32Array, { pages }: Layout): boolean =>
  w[Head.DIRTY_PAGE_COUNT]! > pages >> 2 || Atomics.load(w, Head.PAGES_LEFT) < pages >> 2
/** Whoever finds a table full asks too, also while there are pages enough. */
function isAsked(w: Int32Array, at: Layout): boolean {
  for (let row = Head.LOADS; row < at.undo; row += LoadField.WORDS)
    if (Atomics.load(w, row + LoadField.STATE) === LoadState.ASKED) return true
  return false
}
