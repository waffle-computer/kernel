/**
 * How the page ends a Worker without leaving anything half done, for the kernel's tables and the file store
 * alike: mark it, end its processes, stop it, wait for proof that it is gone, then use its number again.
 */
import { loseDisk } from "../../store/disk/disk-state.ts"
import { type Files, type Kernel } from "../core.ts"

export interface Mortal {
  readonly worker: Worker
  /** Its number in the kernel. In the lock it is one more. */
  readonly number: number
  /** Proof that it is gone: its Web Lock was free. */
  readonly gone: Promise<void>
}
export interface Burial {
  /** It held the lock, and how much of an unfinished change was put back, or minus how much of a finished one was closed. */
  readonly held: boolean
  readonly undone: number
  /** From the start until its processes were over for everybody, and until its number was free again. */
  readonly overMs: number
  readonly goneMs: number
}
const LOCK_LIMIT_MS = 10_000
const POLL_MS = 1

export class Undertaker {
  /** The whole system was given up, so nobody uses these numbers again. */
  isOver = false
  constructor(
    private readonly kernel: Kernel,
    private readonly files: Files,
  ) {
    kernel.handles = files
  }

  /** End a Worker that may be alive and well. Nobody has to wait for the browser to stop it. */
  async condemn(target: Mortal): Promise<Burial> {
    const { kernel } = this
    const { number } = target
    const started = performance.now()
    let gone = false
    void target.gone.then(() => (gone = true))
    if (!(await kernel.mutex.takeAsync(LOCK_LIMIT_MS, () => gone))) {
      // Perhaps this very Worker has the lock, and stands still or has just ended by itself. Then its end is the way to get it.
      target.worker.terminate()
      return this.find(target)
    }
    kernel.condemn(number)
    const overMs = performance.now() - started
    target.worker.terminate()
    while (!gone) {
      if (this.isOver) return { held: false, undone: 0, overMs, goneMs: Infinity }
      kernel.mutex.releaseFor(number + 1)
      await Promise.race([target.gone, new Promise((resolve) => setTimeout(resolve, POLL_MS))])
    }
    return this.bury(number, started, overMs)
  }
  /** After a Worker that ended without a warning. Others may wait for a lock that it held until this is done. */
  async find({ number, gone }: Pick<Mortal, "number" | "gone">): Promise<Burial> {
    const started = performance.now()
    await gone
    return this.bury(number, started, undefined)
  }

  private async bury(number: number, started: number, overMs: number | undefined): Promise<Burial> {
    const { kernel, files } = this
    const { heldLock, undone } = await kernel.recover(number)
    for (const handle of files.orphansOf(number)) {
      await this.lock()
      files.close(handle)
    }
    const over = overMs ?? performance.now() - started
    await kernel.revive(number)
    return { held: heldLock, undone, overMs: over, goneMs: performance.now() - started }
  }
  /** The next update of the page takes the lock as it is. */
  private async lock(): Promise<void> {
    if (!(await this.kernel.mutex.takeAsync(LOCK_LIMIT_MS))) throw new Error("the lock stays taken")
  }

  /** The disk Worker is gone. Nothing is saved any more, and whoever waits for it is told so. */
  async loseDisk(owner: number): Promise<void> {
    const { kernel, files } = this
    loseDisk(files.w, files.at, owner + 1)
    await kernel.endDiskWaits()
  }
}
