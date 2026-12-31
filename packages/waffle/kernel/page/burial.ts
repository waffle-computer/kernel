/**
 * How the page ends a Worker without leaving anything half done, for the kernel's tables and the file store
 * alike: mark it, end its processes, stop it, wait for proof that it is gone, then use its number again.
 */
import type { TableOwner } from "../core/host/table-owner.ts"
import { unlessTold } from "../core/broken-tables.ts"
import { PartRows } from "../tables/part-rows.ts"
import { loseDisk } from "../../store/disk/answers.ts"
import { pause } from "../../store/disk/web-locks.ts"

export interface Mortal {
  readonly worker: Pick<Worker, "terminate">
  /** Its number in the kernel. In the lock it is one more. */
  readonly number: number
  /** Proof that it is gone: its Web Lock was free. Rejects when nobody can say that, or when the system needs it no longer. */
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
/** Nobody has waited for the end of this one. */
const unburied = (overMs = Infinity): Burial => ({
  held: false,
  undone: 0,
  overMs,
  goneMs: Infinity,
})
const LOCK_LIMIT_MS = 10_000
/** Keeps nothing of whoever asks, because the browser may never answer. A failure is for those who wait. */
function watched(gone: Promise<void>): { isGone: boolean } {
  const seen = { isGone: false }
  void gone.then(
    () => (seen.isGone = true),
    () => {},
  )
  return seen
}
/** While a Worker is being ended the page looks each millisecond at first, and then each time after a tenth of the time that has passed. */
const FIRST_LOOK_MS = 1
const LAST_LOOK_MS = 250
const pauseAfter = (ms: number): number => Math.min(LAST_LOOK_MS, Math.max(FIRST_LOOK_MS, ms / 10))

export class Undertaker {
  /** The whole system was given up, so nobody uses these numbers again. What an ended Worker still has counts for the last save. */
  isEnding = false
  /** That is through as well. */
  private isOver = false
  private readonly isPointless = (): boolean => this.isOver
  constructor(private readonly kernel: TableOwner) {}

  /** Nobody here waits for the lock any more, whatever has become of the last save. */
  stopWaiting(): void {
    this.isOver = true
  }

  /** End a Worker that may be alive and well. Nobody has to wait for the browser to stop it. */
  async condemn(target: Mortal): Promise<Burial> {
    const { kernel } = this
    const { number } = target
    const started = performance.now()
    const seen = watched(target.gone)
    const overMs = await kernel.whenFree(
      () => (kernel.condemn(number), performance.now() - started),
      LOCK_LIMIT_MS,
      () => seen.isGone || this.isEnding,
    )
    if (overMs === undefined) {
      // Perhaps this very Worker has the lock, and stands still or has just ended by itself. Then its end is the way to get it.
      target.worker.terminate()
      return this.find(target)
    }
    target.worker.terminate()
    while (!seen.isGone) {
      if (this.isEnding) {
        // Whoever ends it needs no answer any more, and the last save may need what it holds.
        this.inherit(target).catch(unlessTold)
        return unburied(overMs)
      }
      const { core } = kernel
      if (core) core.releaseFor(number)
      else kernel.mutex.releaseFor(number + 1)
      const pauseMs = pauseAfter(performance.now() - started)
      await this.sees(Promise.race([target.gone, pause(pauseMs)]))
    }
    return this.bury(number, started, overMs)
  }
  /** After a Worker that ended without a warning. Others may wait for a lock that it held until this is done. */
  async find({ number, gone }: Pick<Mortal, "number" | "gone">): Promise<Burial> {
    const started = performance.now()
    if (!(await this.sees(gone))) return unburied()
    return this.bury(number, started, undefined)
  }
  /**
   * After a Worker that ends with the whole system. Its number isn't used again, so all that counts is what keeps the last save from its
   * end. With the lock, the change that it was in the middle of is undone, and others get the lock. A mapped file whose buffer it was
   * writing to is free again, with what is written by then. For one that is saved nobody waits, and the volume may be closed by now.
   */
  async inherit({ number, gone }: Pick<Mortal, "number" | "gone">): Promise<void> {
    if (!(await this.sees(gone)) || !this.holdsUpSave(number)) return
    await this.kernel.recover(number, this.isPointless)
  }
  private holdsUpSave(number: number): boolean {
    const { words, at } = this.kernel
    return this.hasLock(number) || new PartRows(words.buffer, at).holdsUnsaved(number)
  }
  /** False when the wait fails and the system is over by then. Nobody here needs the answer any more, and `endMemory` goes on by itself. */
  private async sees(gone: Promise<void>): Promise<boolean> {
    try {
      await gone
      return true
    } catch (error) {
      if (this.isEnding) return false
      throw error
    }
  }

  private async bury(number: number, started: number, overMs: number | undefined): Promise<Burial> {
    const { kernel } = this
    // As in `inherit`. What a burial changes after the last save would pass for a change that is lost.
    if (this.isEnding && !this.holdsUpSave(number)) return unburied(overMs)
    const { heldLock, undone } = await kernel.recover(number, this.isPointless)
    if (this.isEnding) return unburied(overMs)
    const over = overMs ?? performance.now() - started
    await kernel.revive(number, this.isPointless)
    return { held: heldLock, undone, overMs: over, goneMs: performance.now() - started }
  }

  /** Whether this Worker has the lock. Only a hint as long as it lives. */
  hasLock(owner: number): boolean {
    return this.kernel.mutex.holder === owner + 1
  }
  /** Wakes whoever waits for the disk Worker. */
  wakeDiskWaiters(): Promise<void> {
    return this.kernel.endDiskWaits(this.isPointless)
  }
  /** The disk Worker is gone. Nothing is saved any more, and whoever waits for it is told so. */
  async loseDisk(owner: number): Promise<void> {
    const { kernel, isPointless } = this
    // The page has no core while it has the lock itself, and then this Worker doesn't have it.
    kernel.core?.takeOver(owner)
    loseDisk(kernel.words.subarray(kernel.at.base), kernel.at, owner + 1)
    // What it was bringing or taking away. Until this is done, whoever needs it hears that the disk is gone.
    await kernel.loseDisk(isPointless)
    await this.wakeDiskWaiters()
  }
}
