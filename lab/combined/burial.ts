/**
 * How the page ends a Worker without leaving anything half done, for the kernel's tables and the file store
 * alike: mark it, end its processes, stop it, wait for proof that it is gone, then use its number again.
 */
import { loseDisk } from "../files/src/shared/disk-state.ts"
import type { Files } from "./files.ts"
import type { Kernel } from "./kernel/kernel.ts"

export interface Mortal {
  readonly worker: Worker
  /** Its number in the kernel. In the lock it is one more. */
  readonly number: number
  /** Proof that it is gone, see `takeForGood`. */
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

/** Resolves when the holder of this Web Lock is gone. */
export function whenReleased(lockName: string): Promise<void> {
  return navigator.locks.request(lockName, () => undefined) as Promise<unknown> as Promise<void>
}

/**
 * Resolves when a Worker is gone, also one that was still starting. A Worker takes this lock before it touches the
 * tables. If it had it, it is gone now. If it had not, it never gets it, because the page keeps it.
 */
export function takeForGood(lockName: string): Promise<void> {
  return new Promise((taken, failed) => {
    const keep = (): Promise<void> => {
      taken()
      return new Promise(() => {})
    }
    navigator.locks.request(lockName, keep).catch(failed)
  })
}

export class Undertaker {
  constructor(private readonly kernel: Kernel, private readonly files: Files) {
    kernel.handles = files
  }

  /** End a Worker that may be alive and well. Nobody has to wait for the browser to stop it. */
  async condemn(target: Mortal): Promise<Burial> {
    const { kernel } = this
    const { number } = target
    const started = performance.now()
    await this.lock()
    kernel.condemn(number)
    const overMs = performance.now() - started
    target.worker.terminate()
    let gone = false
    void target.gone.then(() => (gone = true))
    while (!gone) {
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
