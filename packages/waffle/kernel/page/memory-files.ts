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
  StoreErrno as Errno,
  mountRow,
} from "../core.ts"
import { changeOrLook } from "../events/page-waits.ts"

/** WebKit loses some wake-ups. The first one comes long before the last page is gone, so this need not be often. */
const LOOK_MS = 1000
/** After a Worker that could not begin, as when its script did not load. That may be over in a moment. */
const FIRST_PAUSE_MS = 250
const MOST_PAUSE_MS = 10_000

/** Makes an empty file system. Its mounted volumes may have `pages` pages altogether. Before anybody else sees the memory. */
export function formatInMemory(memory: SharedArrayBuffer, at: Layout, pages: number): void {
  SharedStore.format(memory, at, false)
  const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  w[Head.DURABLE] = Durable.WORKER
  // The Worker keeps these up to date once it is there.
  w[Head.DISK_BLOCKS] = w[Head.DISK_FREE] = w[Head.DISK_AVAILABLE] = pages
  w[mountRow(FIRST_VOLUME) + MountField.LIMIT]! += pages
}

/** How the page starts its disk Worker. */
export interface Starter<T> {
  /** `undefined` when none could begin. Then nothing is lost: all files are still in shared memory. */
  start(): Promise<T | undefined>
  /** No Worker can be started any more. */
  isOver(): boolean
  /** Tells programs to look at the answers that they wait for. */
  wake(): Promise<void>
}
/**
 * Starts the Worker once it is needed, and again as long as none could begin. In between there is only as much room as the shared
 * memory has. Rejects when `signal` ends it, or when a Worker has begun and failed. The signal ends the Worker too later, also
 * while it starts.
 */
export async function startWhenNeeded<T>(
  w: Int32Array,
  at: Layout,
  signal: AbortSignal,
  starter: Starter<T>,
): Promise<T> {
  signal.addEventListener("abort", () => letGo(w), { once: true })
  for (let pauseMs = FIRST_PAUSE_MS; ; pauseMs = Math.min(2 * pauseMs, MOST_PAUSE_MS)) {
    await untilNeeded(w, at, signal)
    signal.throwIfAborted()
    const started = await starter.start()
    if (started) return started
    const end = performance.now() + pauseMs
    while (!signal.aborted && (performance.now() < end || starter.isOver())) {
      const wake = Atomics.load(w, Head.DISK_WAKE)
      if (refuseRoom(w, at)) await starter.wake()
      await changeOrLook(
        w,
        Head.DISK_WAKE,
        wake,
        Math.max(1, Math.min(LOOK_MS, end - performance.now())),
      )
    }
  }
}
/** Resolves when the shared memory runs low or somebody waits for the Worker, or `signal` ends the wait. */
async function untilNeeded(w: Int32Array, at: Layout, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    const wake = Atomics.load(w, Head.DISK_WAKE)
    // In this order: whoever changes too much after the look finds a sleeper, and wakes it.
    Atomics.store(w, Head.DISK_IDLE, DiskState.GATHERING)
    if (isLow(w, at) || questions(w, at).length > 0) return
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
/** Without a Worker nothing leaves shared memory, so all who wait want room. True when there was somebody. */
function refuseRoom(w: Int32Array, at: Layout): boolean {
  const rows = questions(w, at)
  for (const row of rows) {
    w[row + LoadField.ERRNO] = -Errno.NOSPC
    Atomics.store(w, row + LoadField.STATE, LoadState.DONE)
    Atomics.notify(w, row + LoadField.STATE)
  }
  return rows.length > 0
}
