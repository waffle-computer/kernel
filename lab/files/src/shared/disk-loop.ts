import { Errno } from "../store.ts"
import type { SharedDisk } from "./disk.ts"
import { loseDisk } from "./disk-state.ts"
import { DiskState, END, Head, type Layout, LoadField, LoadState } from "./layout.ts"

/** Commit once programs have been quiet this long, as today. */
const QUIET_MS = 40
/** And at the latest this long after the first change, as today. */
const LATEST_MS = 5000
/** A page must not hang when the disk Worker is gone. */
const PAGE_LIMIT_MS = 10_000

/** Sleep until `DISK_WAKE` is not `wake` any more, for `limitMs` at most. */
export type DiskSleep = (wake: number, limitMs: number) => void

/**
 * The disk Worker's life. It sleeps while nothing changes. An error it did not expect ends the volume, not in silence.
 * It returns only when `isCalled` says so, between two turns. Whoever waits for the disk then goes on waiting.
 */
export function runDisk(
  w: Int32Array, at: Layout, owner: number, disk: SharedDisk,
  sleep: DiskSleep = (wake, limitMs) => void Atomics.wait(w, Head.DISK_WAKE, wake, limitMs),
  isCalled: () => boolean = () => false,
): void {
  const calm = new Calm(w, disk)
  try {
    while (!isCalled()) turn(w, disk, calm, sleep)
  } catch (error) {
    loseDisk(w, at, owner)
    throw error
  }
}

/** Do what is due, or sleep. */
function turn(w: Int32Array, disk: SharedDisk, calm: Calm, sleep: DiskSleep): void {
  const wake = Atomics.load(w, Head.DISK_WAKE)
  const unsaved = isDirty(w)
  // Before looking for work, so that a change after the look wakes us. With changes waiting, only a sync, a page that is
  // needed or too many changed pages should.
  Atomics.store(w, Head.DISK_IDLE, unsaved ? DiskState.GATHERING : DiskState.IDLE)
  disk.serveLoads()
  const left = timeLeft(w, unsaved, calm)
  if (left <= 0) {
    disk.commit()
    calm.reset()
    // One step of a new log goes with every commit, or programs that sync without a pause would let the old one grow.
    disk.step()
    return
  }
  if (disk.step()) return
  sleep(wake, left)
}

/** Milliseconds until a commit is due. */
function timeLeft(w: Int32Array, unsaved: boolean, calm: Calm): number {
  if (Atomics.load(w, Head.SYNC_WANT) !== Atomics.load(w, Head.SYNC_DONE)) return 0
  return calm.left(unsaved || isDirty(w))
}

function isDirty(w: Int32Array): boolean {
  return Atomics.load(w, Head.DIRTY_INODES) !== END || Atomics.load(w, Head.DIRTY_DENTRIES) !== END || Atomics.load(w, Head.DIRTY_PAGES) !== END
}

/** Tells how long the disk may still be left alone. */
class Calm {
  /** When the first of them was seen, or 0. */
  private first = 0
  private since = 0
  private changes = 0
  constructor(
    private readonly w: Int32Array,
    private readonly disk: SharedDisk,
  ) {}

  reset(): void {
    this.first = 0
  }

  left(dirty: boolean): number {
    if (this.w[Head.FAILED] !== 0) return Infinity
    const now = performance.now()
    const retry = this.disk.isRefusing ? this.disk.retryAt - now : Infinity
    // What the disk did not take waits for the next try, and everything after it too.
    if (!dirty || this.w[Head.SYNC_ERRNO] !== 0) return retry
    const changes = Atomics.load(this.w, Head.CHANGES)
    if (this.first === 0 || changes !== this.changes) this.since = now
    if (this.first === 0) this.first = now
    this.changes = changes
    if (this.w[Head.DIRTY_PAGE_COUNT]! > this.disk.at.pages >> 2) return 0
    return Math.min(retry, this.since + QUIET_MS - now, this.first + LATEST_MS - now)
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
  // Asked first, looked second. Whoever finds the disk Worker gone looks in the other order, so one of us sees the other.
  if (Atomics.load(w, Head.DISK_GONE) !== 0) {
    Atomics.store(w, state, LoadState.NONE)
    return -Errno.IO
  }
  Atomics.add(w, Head.DISK_WAKE, 1)
  Atomics.notify(w, Head.DISK_WAKE)
  while (Atomics.load(w, state) === LoadState.ASKED) wait(state)
  return w[at + LoadField.ERRNO]!
}
