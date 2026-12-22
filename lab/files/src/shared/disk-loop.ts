import type { SharedDisk } from "./disk.ts"
import { DiskState, END, Head, LoadField, LoadState } from "./layout.ts"

/** Commit once programs have been quiet this long, as today. */
const QUIET_MS = 40
/** And at the latest this long after the first change, as today. */
const LATEST_MS = 5000

/** The disk Worker's life. It sleeps while nothing changes. */
export function runDisk(w: Int32Array, disk: SharedDisk): never {
  for (;;) {
    waitForWork(w, disk)
    waitForQuiet(w, disk)
    disk.commit()
  }
}

function wanted(w: Int32Array): boolean {
  return Atomics.load(w, Head.SYNC_WANT) !== Atomics.load(w, Head.SYNC_DONE)
}
function dirty(w: Int32Array): boolean {
  return Atomics.load(w, Head.DIRTY_INODES) !== END || Atomics.load(w, Head.DIRTY_DENTRIES) !== END || Atomics.load(w, Head.DIRTY_PAGES) !== END
}

function waitForWork(w: Int32Array, disk: SharedDisk): void {
  for (;;) {
    const wake = Atomics.load(w, Head.DISK_WAKE)
    Atomics.store(w, Head.DISK_IDLE, DiskState.IDLE)
    if (disk.serveLoads()) continue
    if (wanted(w) || dirty(w)) break
    Atomics.wait(w, Head.DISK_WAKE, wake)
  }
}

function waitForQuiet(w: Int32Array, disk: SharedDisk): void {
  const latest = performance.now() + LATEST_MS
  for (;;) {
    const wake = Atomics.load(w, Head.DISK_WAKE)
    const changes = Atomics.load(w, Head.CHANGES)
    Atomics.store(w, Head.DISK_IDLE, DiskState.GATHERING)
    if (disk.serveLoads()) continue
    if (wanted(w)) return
    const woken = Atomics.wait(w, Head.DISK_WAKE, wake, QUIET_MS) !== "timed-out"
    if (woken || Atomics.load(w, Head.CHANGES) === changes || performance.now() > latest) return
  }
}

/** A program's side of `serveLoads`: note what is needed and stop this Worker until it is there. */
export function askLoad(w: Int32Array, ino: number, first: number, count: number): number {
  return ask(w, ino, first, count, (at) => void Atomics.wait(w, at, LoadState.ASKED))
}
/** For the tests' main thread, which engines do not let wait. */
export function askLoadSpinning(w: Int32Array, ino: number, first: number, count: number): number {
  return ask(w, ino, first, count, () => {})
}
function ask(w: Int32Array, ino: number, first: number, count: number, wait: (at: number) => void): number {
  const at = claim(w)
  w[at + LoadField.INODE] = ino
  w[at + LoadField.FIRST] = first
  w[at + LoadField.COUNT] = count
  Atomics.store(w, at + LoadField.STATE, LoadState.ASKED)
  Atomics.add(w, Head.DISK_WAKE, 1)
  Atomics.notify(w, Head.DISK_WAKE)
  while (Atomics.load(w, at + LoadField.STATE) === LoadState.ASKED) wait(at + LoadField.STATE)
  const errno = w[at + LoadField.ERRNO]!
  Atomics.store(w, at + LoadField.STATE, LoadState.FREE)
  return errno
}
function claim(w: Int32Array): number {
  for (;;) {
    for (let at = Head.LOADS; at < Head.WORDS; at += LoadField.WORDS) {
      if (Atomics.compareExchange(w, at + LoadField.STATE, LoadState.FREE, LoadState.CLAIMED) === LoadState.FREE) return at
    }
    Atomics.wait(w, Head.LOADS + LoadField.STATE, LoadState.ASKED, 1)
  }
}
