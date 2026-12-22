import type { SharedDisk } from "./disk.ts"
import { DiskState, END, Head } from "./layout.ts"

/** Commit once programs have been quiet this long, as today. */
const QUIET_MS = 40
/** And at the latest this long after the first change, as today. */
const LATEST_MS = 5000

/** The disk Worker's life. It sleeps while nothing changes. */
export function runDisk(w: Int32Array, disk: SharedDisk): never {
  for (;;) {
    waitForWork(w)
    waitForQuiet(w)
    disk.commit()
  }
}

function wanted(w: Int32Array): boolean {
  return Atomics.load(w, Head.SYNC_WANT) !== Atomics.load(w, Head.SYNC_DONE)
}
function dirty(w: Int32Array): boolean {
  return Atomics.load(w, Head.DIRTY_INODES) !== END || Atomics.load(w, Head.DIRTY_DENTRIES) !== END || Atomics.load(w, Head.DIRTY_PAGES) !== END
}

function waitForWork(w: Int32Array): void {
  for (;;) {
    const wake = Atomics.load(w, Head.DISK_WAKE)
    Atomics.store(w, Head.DISK_IDLE, DiskState.IDLE)
    if (wanted(w) || dirty(w)) break
    Atomics.wait(w, Head.DISK_WAKE, wake)
  }
}

function waitForQuiet(w: Int32Array): void {
  const latest = performance.now() + LATEST_MS
  for (;;) {
    const wake = Atomics.load(w, Head.DISK_WAKE)
    const changes = Atomics.load(w, Head.CHANGES)
    Atomics.store(w, Head.DISK_IDLE, DiskState.GATHERING)
    if (wanted(w)) return
    const woken = Atomics.wait(w, Head.DISK_WAKE, wake, QUIET_MS) !== "timed-out"
    if (woken || Atomics.load(w, Head.CHANGES) === changes || performance.now() > latest) return
  }
}
