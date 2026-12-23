import {
  StoreErrno as Errno,
  isDirty,
  loseDisk,
  DiskHold,
  DiskState,
  FileState,
  Head,
  type Layout,
  LOAD_NAMES,
  LOAD_ROOM,
  LoadField,
  LoadState,
  LossState,
  type PageLoader,
  sleep,
} from "../../kernel/core.ts"
import type { SharedDisk } from "./disk.ts"
import { type DiskFile, HandleLost } from "./disk-file.ts"
import { setFileState } from "./disk-hold.ts"
import { Flag, NO_ERROR } from "./head-values.ts"

/** Commit once programs have been quiet this long, as today. */
const QUIET_MS = 40
/** And at the latest this long after the first change, as today. */
const LATEST_MS = 5000
/** Ask the browser this often, while something is saved, whether the file is still the site's. An answer takes about half a millisecond. */
const ASK_EVERY_MS = 1000
/**
 * The sign of a clear can come before the files are gone, and Firefox does not go on with the clear while this Worker sleeps
 * with the file open. So after a sign, ask again after this long, then after twice as long, until the pause would be over the most.
 */
const ASK_AGAIN_MS = 5
const ASK_AGAIN_MOST_MS = 3000
/** Work that ends the open file this many times in a row is not the browser's restart but a device that fails. */
const LOSSES_MOST = 3
/** A page must not hang when the disk Worker is gone. */
const PAGE_LIMIT_MS = 10_000

/** Sleep until `DISK_WAKE` is not `wake` any more, for `limitMs` at most. */
export type DiskSleep = (wake: number, limitMs: number) => void

/** What the loop needs of a volume's file beyond its bytes. */
export interface OpenFile extends DiskFile {
  readonly isLost: boolean
  isCurrent(): Promise<boolean>
  reopen(): Promise<boolean>
}
export interface DiskJob {
  readonly w: Int32Array
  readonly at: Layout
  /** The disk Worker's number in the store. */
  readonly owner: number
  readonly disk: SharedDisk
  readonly file: OpenFile
  readonly sleep?: DiskSleep
  /** The volume's lock: take it, which can take as long as another tab lives, or give it back. */
  takeLock(): Promise<void>
  giveLockBack(): Promise<void>
}

/** Why a mount is over, although this Worker is well. */
export class MountOver extends Error {
  constructor(
    readonly state: FileState,
    message: string,
  ) {
    super(message)
  }
}

/** The disk Worker's life. It sleeps while nothing changes. An error it did not expect ends the volume, not in silence. */
export async function runDisk(job: DiskJob): Promise<never> {
  const { w, at, owner } = job
  const loop = new DiskLoop(job)
  try {
    for (;;) await loop.turn()
  } catch (error) {
    if (error instanceof MountOver) setFileState(w, error.state)
    loseDisk(w, at, owner)
    throw error
  }
}

class DiskLoop {
  private readonly calm: Calm
  private readonly sleep: DiskSleep
  /** When the browser was last asked about the file. */
  private askedAt = performance.now()
  /** How many doubts there had been at the last look, when the next question for the last of them is due, and the pause after it. */
  private doubts = 0
  private askAgainAt = Infinity
  private pause = ASK_AGAIN_MS
  private losses = 0
  constructor(private readonly job: DiskJob) {
    const { w, disk } = job
    this.calm = new Calm(w, disk)
    this.sleep = job.sleep ?? ((wake, limitMs) => sleep(w, Head.DISK_WAKE, wake, limitMs))
  }

  async turn(): Promise<void> {
    const { w, file } = this.job
    // Read before anything is looked at, so that whatever comes after the look ends the sleep.
    const wake = Atomics.load(w, Head.DISK_WAKE)
    try {
      if (file.isLost) {
        await this.openAgain()
        await this.commit()
      }
      if (!file.isLost) await this.settleDoubt()
      // Else the next turn opens it again. Until then nothing can be read, and that is no place's fault.
      if (!file.isLost) await this.workOrLetGo(wake)
    } catch (error) {
      // The next turn opens the file again. Whoever waits goes on waiting.
      if (!(error instanceof HandleLost)) throw error
    }
    this.losses = file.isLost ? this.losses + 1 : 0
    if (this.losses > LOSSES_MOST)
      throw new MountOver(FileState.BROKEN, "the volume's file ends again and again")
  }

  private async workOrLetGo(wake: number): Promise<void> {
    if (Atomics.load(this.job.w, Head.DISK_HOLD) === DiskHold.LET_GO) await this.letGo()
    else await this.work(wake)
  }

  /** Do what is due, or sleep. */
  private async work(wake: number): Promise<void> {
    const { w, disk } = this.job
    const unsaved = isDirty(w) || disk.isGathering
    // Before looking for work, so that a change after the look wakes us. With changes waiting, only a sync, a page that is
    // needed or too many changed pages should.
    Atomics.store(w, Head.DISK_IDLE, unsaved ? DiskState.GATHERING : DiskState.IDLE)
    disk.serveLoads()
    if (Atomics.load(w, Head.LOSS) === LossState.SEEN) disk.forgetLoss()
    const left = timeLeft(w, unsaved, this.calm)
    if (left > 0 && this.isCrowded()) return disk.putDown()
    if (left > 0) {
      if (!disk.step())
        this.sleep(wake, Math.min(left, Math.max(0, this.askAgainAt - performance.now())))
      return
    }
    await this.commit()
    // One step for the tree on disk goes with every commit, or programs that sync without a pause would let the log grow.
    disk.step()
  }

  /** So many pages are changed that programs would soon find none. What the disk did not take waits for the next try. */
  private isCrowded(): boolean {
    const { w, disk } = this.job
    return (
      Atomics.load(w, Head.SYNC_ERRNO) === NO_ERROR &&
      w[Head.DIRTY_PAGE_COUNT]! > disk.at.pages >> 2
    )
  }

  private async settleDoubt(): Promise<void> {
    const doubts = Atomics.load(this.job.w, Head.FILE_DOUBTS)
    if (doubts !== this.doubts) this.pause = ASK_AGAIN_MS
    else if (performance.now() < this.askAgainAt) return
    this.doubts = doubts
    await this.ask()
    this.askAgainAt = this.pause > ASK_AGAIN_MOST_MS ? Infinity : performance.now() + this.pause
    this.pause *= 2
  }

  /** Is the file still the site's? If not, the mount is over, unless only the handle has ended. */
  private async ask(): Promise<void> {
    const { file } = this.job
    this.askedAt = performance.now()
    if (!(await file.isCurrent()) && !file.isLost)
      throw new MountOver(FileState.CLEARED, "the site's data was cleared")
  }

  /**
   * Save and answer. When it is time to ask about the file, that happens while the disk is at work, and the answer comes after it.
   * Not when the file is given up: a page that is left waits for this answer, and WebKit answers a Worker only while its page
   * is not busy.
   */
  private async commit(isLast = false): Promise<void> {
    const { w, disk, file } = this.job
    const want = Atomics.load(w, Head.SYNC_WANT)
    const asking =
      isLast || performance.now() - this.askedAt < ASK_EVERY_MS ? undefined : this.ask()
    // If saving throws, that is the error that counts.
    asking?.catch(() => undefined)
    disk.save(want !== Atomics.load(w, Head.SYNC_DONE))
    await asking
    // When WebKit's network process has restarted, a Worker that slept meanwhile hears that the quota is used up. It has to
    // go back to its event loop to hear the truth. So nobody is told of a full disk before that.
    if (disk.isRefusing && !file.isLost) await this.ask()
    if (file.isLost) return
    disk.answer(want)
    this.calm.reset()
  }

  /** Save, close the file, and wait until somebody wants it back. Then go on, but only if it is as it was. */
  private async letGo(): Promise<void> {
    const { w, file, giveLockBack, takeLock } = this.job
    await this.commit(true)
    if (file.isLost) return
    // WebKit closes it only when the page has time, and a page that is left has none before it knows this.
    setFileState(w, FileState.CLOSING)
    file.close()
    await giveLockBack()
    setFileState(w, FileState.CLOSED)
    for (;;) {
      const wake = Atomics.load(w, Head.DISK_WAKE)
      if (Atomics.load(w, Head.DISK_HOLD) !== DiskHold.LET_GO) break
      this.sleep(wake, Infinity)
    }
    await takeLock()
    await this.openAgain()
  }

  private async openAgain(): Promise<void> {
    const { w, disk, file } = this.job
    if (!(await file.reopen()))
      throw new MountOver(FileState.CLEARED, "the volume is not there any more")
    if (!disk.isStillMine())
      throw new MountOver(
        FileState.CHANGED,
        "somebody else has written to this volume, or a root record is there in part",
      )
    // Here, because the file may have ended while it was taken back, and then the next turn opens it.
    setFileState(w, FileState.OPEN)
  }
}

/** Milliseconds until a commit is due. */
function timeLeft(w: Int32Array, unsaved: boolean, calm: Calm): number {
  if (Atomics.load(w, Head.SYNC_WANT) !== Atomics.load(w, Head.SYNC_DONE)) return 0
  return calm.left(unsaved || isDirty(w))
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
    if (!dirty) this.first = 0
    // What the disk did not take waits for the next try, and everything after it too.
    if (!dirty || this.w[Head.SYNC_ERRNO] !== 0) return retry
    const changes = Atomics.load(this.w, Head.CHANGES)
    if (this.first === 0 || changes !== this.changes) this.since = now
    if (this.first === 0) this.first = now
    this.changes = changes
    return Math.min(retry, this.since + QUIET_MS - now, this.first + LATEST_MS - now)
  }
}

/** What a store in a Worker of its own needs as its `loader`. */
export const loaderFor = (w: Int32Array, owner: number): PageLoader => ({
  load: (ino, first, count) => askLoad(w, owner, ino, first, count),
  names: (directory) => askLoad(w, owner, directory, LOAD_NAMES, 0),
  room: (pages) => askLoad(w, owner, 0, LOAD_ROOM, pages),
})

/** Worker `owner`'s side of `serveLoads`: note what is needed and stop this Worker until it is there. */
export function askLoad(
  w: Int32Array,
  owner: number,
  ino: number,
  first: number,
  count: number,
  wait = (at: number) => sleep(w, at, LoadState.ASKED),
): number {
  return ask(w, owner, ino, first, count, wait)
}
/** For the tests' main thread, which engines do not let wait. */
export function askLoadSpinning(
  w: Int32Array,
  owner: number,
  ino: number,
  first: number,
  count: number,
): number {
  const limit = performance.now() + PAGE_LIMIT_MS
  return ask(w, owner, ino, first, count, () => {
    if (performance.now() > limit)
      throw new Error(`the disk Worker did not bring page ${first} of row ${ino}`)
  })
}
function ask(
  w: Int32Array,
  owner: number,
  ino: number,
  first: number,
  count: number,
  wait: (state: number) => void,
): number {
  const at = Head.LOADS + owner * LoadField.WORDS
  const state = at + LoadField.STATE
  // The last Worker with this number may have died waiting. Its answer is written before ours is asked for.
  while (Atomics.load(w, state) === LoadState.ASKED) wait(state)
  w[at + LoadField.INODE] = ino
  w[at + LoadField.FIRST] = first
  w[at + LoadField.COUNT] = count
  Atomics.store(w, state, LoadState.ASKED)
  // Asked first, looked second. Whoever finds the disk Worker gone looks in the other order, so one of us sees the other.
  if (Atomics.load(w, Head.DISK_GONE) !== Flag.DOWN) {
    Atomics.store(w, state, LoadState.NONE)
    return -Errno.IO
  }
  Atomics.add(w, Head.DISK_WAKE, 1)
  Atomics.notify(w, Head.DISK_WAKE)
  while (Atomics.load(w, state) === LoadState.ASKED) wait(state)
  return w[at + LoadField.ERRNO]!
}
