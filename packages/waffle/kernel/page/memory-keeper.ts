/** The disk Worker's work in a page without a volume: it keeps pages of files in its own memory when the shared ones run low. */
import type { DiskFile } from "../../store/disk/disk-file.ts"
import type { DiskSleep } from "../../store/disk/disk-loop.ts"
import { Index } from "../../store/disk/index.ts"
import { Tree } from "../../store/disk/tree.ts"
import { isFailedAllocation } from "../../proc/intrinsics/allocation.ts"
import {
  DiskHold,
  DiskState,
  Head,
  type Layout,
  LOAD_ROOM,
  LoadField,
  LoadState,
  MemoryPages,
  type MemoryPlaces,
  PageCache,
  SharedLock,
  StoreErrno as Errno,
} from "../core.ts"

/** Pages that one read brings back, at most. */
const LOAD_AHEAD = 64
const noFile = (): never => {
  throw new Error("this page has no volume")
}
/** No file here is in a volume, so nobody ever reads this one. */
const NO_FILE: DiskFile = {
  read: noFile,
  write: noFile,
  flush: noFile,
  truncate: noFile,
  getSize: noFile,
  close: noFile,
}

export class MemoryKeeper {
  readonly lock: SharedLock
  private readonly pages: MemoryPages
  private readonly cache: PageCache
  /** Called after waiting programs got their pages. */
  onAnswered: () => void = () => {}

  constructor(
    private readonly w: Int32Array,
    private readonly at: Layout,
    owner: number,
    places: MemoryPlaces,
  ) {
    this.lock = new SharedLock(w, owner)
    this.pages = new MemoryPages(w, at, this.locked, places)
    this.cache = new PageCache(w, at, this.locked, NO_FILE, new Index(Tree.inMemory()), this.pages)
  }

  /** Until the page gives everything up. */
  run(sleep: DiskSleep): void {
    const { w } = this
    while (Atomics.load(w, Head.DISK_HOLD) !== DiskHold.LET_GO) {
      // Both before the look, so that whatever comes after it ends the sleep.
      const wake = Atomics.load(w, Head.DISK_WAKE)
      Atomics.store(w, Head.DISK_IDLE, DiskState.IDLE)
      if (!this.turn()) sleep(wake, Infinity)
    }
  }
  /** False when there is nothing more to do. */
  turn(): boolean {
    this.serve()
    this.hasRoom(0)
    return this.pages.step()
  }

  /** Answer those who wait for pages. */
  private serve(): void {
    const { w, at } = this
    let isAnswered = false
    for (let row = Head.LOADS; row < at.undo; row += LoadField.WORDS) {
      if (Atomics.load(w, row + LoadField.STATE) !== LoadState.ASKED) continue
      w[row + LoadField.ERRNO] = this.answer(row)
      Atomics.store(w, row + LoadField.STATE, LoadState.DONE)
      Atomics.notify(w, row + LoadField.STATE)
      isAnswered = true
    }
    if (isAnswered) this.onAnswered()
  }
  private answer(row: number): number {
    const { w } = this
    const first = w[row + LoadField.FIRST]!
    const count = w[row + LoadField.COUNT]!
    if (first !== LOAD_ROOM) return this.bring(w[row + LoadField.INODE]!, first, count)
    // Who wants none has found a table full. Names and files can't leave it, because nothing else has them.
    return count > 0 && this.hasRoom(count) ? 0 : -Errno.NOSPC
  }
  /** Each page that comes back leaves a place for another one, so this goes on when there is no room for more. */
  private bring(inode: number, first: number, count: number): number {
    this.hasRoom(0)
    const most = Math.min(LOAD_AHEAD, this.at.pages >> 3)
    return this.pages.bring(inode, first, Math.min(Math.max(count, 1), most))
  }
  /** Whether that many pages are free, after some have left. */
  private hasRoom(count: number): boolean {
    try {
      return this.cache.hasRoom(count)
    } catch (error) {
      // The browser gives no more memory. For programs that is a full disk, and what is there stays.
      if (isFailedAllocation(error)) return Atomics.load(this.w, Head.PAGES_LEFT) >= count
      throw error
    }
  }

  private readonly locked = <T>(work: () => T): T => {
    this.lock.take()
    try {
      const result = work()
      this.lock.drop()
      return result
    } catch (error) {
      // Memory is asked for before anything changes. After any other error this Worker ends, and whoever finds it gone
      // sees by the lock that a change was under way.
      if (isFailedAllocation(error)) this.lock.drop()
      throw error
    }
  }
}
