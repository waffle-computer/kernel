/**
 * How the page ends a Worker without leaving anything half done, for the kernel's tables and the file store
 * alike: mark it in both, end its processes, stop it, wait for proof that it is gone, then use its number again.
 */
import { loseDisk } from "../files/src/shared/disk-state.ts"
import type { Files } from "./files.ts"
import type { Kernel } from "./kernel/kernel.ts"
import { F, FileKind } from "./kernel/layout.ts"

export interface Mortal {
  readonly worker: Worker
  /** Its number in the kernel. In the store it is one more. */
  readonly number: number
  /** Proof that it is gone, see `takeForGood`. */
  readonly gone: Promise<void>
}
export interface Burial {
  /** It held a lock, and how much of an unfinished change was put back. */
  readonly heldKernel: boolean
  readonly heldStore: boolean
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
  private readonly rows: { readonly row: number; readonly inherited: boolean }[] = []
  constructor(private readonly kernel: Kernel, private readonly files: Files) {
    // The page may not sleep for a lock, so it closes files in turns of its own.
    kernel.onReleased = (row, inherited) => void this.rows.push({ row, inherited })
  }

  /** End a Worker that may be alive and well. Nobody has to wait for the browser to stop it. */
  async condemn(target: Mortal): Promise<Burial> {
    const { kernel, files } = this
    const { number } = target
    const started = performance.now()
    // The store's lock first: a Worker may want the kernel's while it has that one, and never the other way round.
    if (!(await files.lockAsync(LOCK_LIMIT_MS))) throw new Error("the store's lock stays taken")
    files.retireLocked(number + 1)
    await kernel.condemnAsync(number)
    files.unlock()
    await this.closeFiles()
    const overMs = performance.now() - started
    target.worker.terminate()
    let gone = false
    void target.gone.then(() => (gone = true))
    while (!gone) {
      kernel.releaseFor(number)
      files.releaseFor(number + 1)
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
    const heldStore = files.settleAfter(number + 1)
    const { heldLock, undone } = await kernel.recover(number)
    await this.closeFiles()
    const over = overMs ?? performance.now() - started
    files.admit(number + 1)
    await kernel.revive(number)
    return { heldKernel: heldLock, heldStore, undone, overMs: over, goneMs: performance.now() - started }
  }
  /** Close what its processes had open. */
  private async closeFiles(): Promise<void> {
    const { kernel, files, rows } = this
    const done: number[] = []
    for (const { row, inherited } of rows.splice(0)) {
      const kind: FileKind = kernel.fileWord(row, F.Kind)
      if (kind !== FileKind.Held) throw new Error(`row ${row} is ${FileKind[kind]}`)
      const handle = inherited ? files.handleOf(row) : kernel.fileWord(row, F.Object)
      done.push(row)
      if (handle <= 0) continue
      await files.lockAsync(LOCK_LIMIT_MS)
      files.close(handle)
    }
    if (done.length === 0) return
    await kernel.lockAsync()
    kernel.freeRows(done)
  }

  /** The disk Worker is gone. Nothing is saved any more, and whoever waits for it is told so. */
  async loseDisk(owner: number): Promise<void> {
    const { kernel, files } = this
    // It keeps no undo log, so the store has a way of its own to end what it was doing.
    loseDisk(files.w, files.at, owner + 1)
    await kernel.takeOver(owner)
  }
}
