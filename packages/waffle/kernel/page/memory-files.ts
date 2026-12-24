/**
 * The page's side of files that are only in memory, for a page without a volume. Its root is a volume in memory, as `/tmp` is
 * beside a saved one. So its files may have more than the shared pages: a Worker keeps the rest. Most pages never need that
 * Worker, so it starts when the shared pages run low. Until it is there, whoever needs room waits as for a slow disk.
 */
import { letGo } from "../../store/disk/disk-hold.ts"
import { Flag } from "../../store/disk/head-values.ts"
import {
  DiskState,
  FIRST_VOLUME,
  Head,
  InodeField,
  type Layout,
  LoadField,
  LoadState,
  MountField,
  MountState,
  ROOT_INO,
  SharedStore,
  mountRow,
} from "../core.ts"
import { changeOrLook } from "../events/page-waits.ts"

/** The volume that the root is in. The first one is what a disk would save. */
const ROOT_VOLUME = FIRST_VOLUME + 1
/** WebKit loses some wake-ups. The first one comes long before the last page is gone, so this need not be often. */
const LOOK_MS = 1000

/** Makes an empty file system whose files are only in memory, and may have `pages` pages altogether. Before anybody else sees the memory. */
export function formatInMemory(memory: SharedArrayBuffer, at: Layout, pages: number): void {
  // Whoever finds no free page asks the disk Worker for one, as beside a volume.
  SharedStore.format(memory, at, true)
  const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  w[at.inode + ROOT_INO * InodeField.WORDS + InodeField.VOLUME] = ROOT_VOLUME
  // The root has the first number, as in every volume.
  w[Head.NEXT_MEMORY_FILE] = ROOT_INO
  const root = mountRow(ROOT_VOLUME)
  w[root + MountField.STATE] = MountState.MOUNTED
  // It hides no directory and no name leads to it, so those fields stay 0, and nobody can take it out.
  w[root + MountField.LIMIT] = pages
  w[mountRow(FIRST_VOLUME) + MountField.LIMIT] = pages
  // Nothing is ever saved, so a sync has nothing to wait for.
  w[Head.MARKED] = Flag.UP
  // As if it slept: the first who finds few pages left wakes it.
  w[Head.DISK_IDLE] = DiskState.IDLE
}

/**
 * Resolves when the shared pages run low or somebody waits for the Worker, or `signal` ends the wait. That one ends the Worker too later, also while it starts.
 * A wake-up alone says little: the page's own changes wake the disk Worker of a saved volume, whatever they are.
 */
export async function untilNeeded(w: Int32Array, at: Layout, signal: AbortSignal): Promise<void> {
  signal.addEventListener("abort", () => letGo(w), { once: true })
  while (!signal.aborted) {
    const wake = Atomics.load(w, Head.DISK_WAKE)
    // In this order: whoever takes a page after the look finds a sleeper, and wakes it.
    Atomics.store(w, Head.DISK_IDLE, DiskState.IDLE)
    if (Atomics.load(w, Head.PAGES_LEFT) < at.pages >> 2 || isAsked(w, at)) return
    await changeOrLook(w, Head.DISK_WAKE, wake, LOOK_MS)
  }
}
/** Whoever finds a table full asks too, also while there are pages enough. */
function isAsked(w: Int32Array, at: Layout): boolean {
  for (let row = Head.LOADS; row < at.undo; row += LoadField.WORDS)
    if (Atomics.load(w, row + LoadField.STATE) === LoadState.ASKED) return true
  return false
}
