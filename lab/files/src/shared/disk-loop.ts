import type { SharedDisk } from "./disk.ts"
import { DiskState, END, Head, LoadField, LoadState } from "./layout.ts"

/** Commit once programs have been quiet this long, as today. */
const QUIET_MS = 40
/** And at the latest this long after the first change, as today. */
const LATEST_MS = 5000

/** A page must not hang when the disk Worker is gone. */
const PAGE_LIMIT_MS = 10_000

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

/** Worker `owner`'s side of `serveLoads`: note what is needed and stop this Worker until it is there. */
export function askLoad(w: Int32Array, owner: number, ino: number, first: number, count: number): number {
  return ask(w, owner, ino, first, count, (at) => void Atomics.wait(w, at, LoadState.ASKED))
}
/** For the tests' main thread, which engines do not let wait. */
export function askLoadSpinning(w: Int32Array, owner: number, ino: number, first: number, count: number): number {
  const limit = performance.now() + PAGE_LIMIT_MS
  return ask(w, owner, ino, first, count, () => {
    if (performance.now() > limit) throw new Error(`the disk Worker did not bring page ${first} of file ${ino}`)
  })
}
function ask(w: Int32Array, owner: number, ino: number, first: number, count: number, wait: (state: number) => void): number {
  const at = Head.LOADS + owner * LoadField.WORDS
  const state = at + LoadField.STATE
  // The last Worker with this number may have died waiting. Its answer is written before ours is asked for.
  while (Atomics.load(w, state) === LoadState.ASKED) wait(state)
  w[at + LoadField.INODE] = ino
  w[at + LoadField.FIRST] = first
  w[at + LoadField.COUNT] = count
  Atomics.store(w, state, LoadState.ASKED)
  Atomics.add(w, Head.DISK_WAKE, 1)
  Atomics.notify(w, Head.DISK_WAKE)
  while (Atomics.load(w, state) === LoadState.ASKED) wait(state)
  return w[at + LoadField.ERRNO]!
}
