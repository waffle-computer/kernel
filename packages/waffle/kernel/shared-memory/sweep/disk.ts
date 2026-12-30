import { Answer, type PageLoader, type RustCore } from "../../core.ts"
import { workerBuffers } from "../delivery/worker.ts"
import { type Homes, PartKeeper } from "./keeper.ts"
import { bringFromDisk } from "./needs.ts"
import { PartRows } from "./rows.ts"
import { drive, type PartWait, pause, type Steps } from "./steps.ts"

/** A part that could not be saved is tried again after this long, unless a program asks for a save before. */
const RETRY_MS = 5000

/**
 * The disk Worker's side of mapped files, for the loop of a volume. All of it happens in the loop's own turn: to make room it writes
 * changed pages, and the loop knows when the file may grow for that.
 */
export class DiskSweep {
  private readonly rows: PartRows
  private readonly keeper: PartKeeper<unknown>
  private readonly retryAt = new Map<number, number>()
  private mayWrite = true

  constructor(
    core: RustCore,
    loader: PageLoader,
    private readonly homes: Homes = workerBuffers(core),
    private readonly failed: (error: unknown) => void = console.error,
  ) {
    this.rows = new PartRows(core.modules.tables.buffer, core.around.at)
    const needs = bringFromDisk(core, loader, () => this.mayWrite)
    this.keeper = new PartKeeper({
      core: () => core,
      rows: this.rows,
      homes,
      needs: () => needs,
      isDisk: true,
    })
  }

  get hasAny(): boolean {
    return this.rows.hasAny
  }
  /** Another number whenever there is more to save. */
  get changes(): number {
    return this.rows.brings
  }
  /** Something in a buffer isn't in its file's pages yet, so it is no change of the store either. */
  get isDirty(): boolean {
    return this.rows.unsaved().some((part) => this.isDue(part))
  }
  /** Nobody maps some part of a stored file any more. */
  get hasUnmapped(): boolean {
    return this.unmapped().length > 0
  }

  /**
   * Before each save of the disk, and after the number of the last sync that it answers was read. 0 when the file's pages have all that
   * was in the buffers by then, or the errno of what could not be saved. `undefined` when it takes longer than `limitMs`: then nobody
   * may hear yet that something is saved.
   */
  async save(limitMs = Infinity): Promise<number | undefined> {
    const until = performance.now() + limitMs
    let errno: number = Answer.DONE
    for (const part of this.rows.unsaved()) {
      const saved = await this.within(this.keeper.save(part), until)
      if (saved === undefined) return undefined
      this.note(part, saved)
      errno ||= Math.abs(saved)
    }
    return errno
  }

  /** The same where the loop may neither wait nor let the file grow. */
  saveNow(): number | undefined {
    let errno: number = Answer.DONE
    this.mayWrite = false
    try {
      for (const part of this.rows.unsaved()) {
        const step = this.keeper.save(part).next()
        if (!step.done) return undefined
        this.note(part, step.value)
        errno ||= Math.abs(step.value)
      }
      return errno
    } finally {
      this.mayWrite = true
    }
  }

  /** Saves and lets go what nobody maps. What takes longer than `limitMs` is for the next turn. */
  async sweep(limitMs: number): Promise<void> {
    const until = performance.now() + limitMs
    for (const part of this.unmapped()) {
      const errno = await this.within(this.keeper.retire(part), until)
      if (errno === undefined) return
      this.note(part, errno)
    }
  }

  private unmapped(): number[] {
    return this.rows
      .unmapped()
      .filter((part) => this.isDue(part) && this.rows.isInFirstVolume(part))
  }

  private isDue(part: number): boolean {
    return (this.retryAt.get(part) ?? 0) <= performance.now()
  }

  private note(part: number, errno: number): void {
    if (errno === Answer.DONE) return void this.retryAt.delete(part)
    if (this.isDue(part)) this.failed(new Error(`could not save mapped part ${part} (${errno})`))
    this.retryAt.set(part, performance.now() + RETRY_MS)
  }

  /** The page may not answer in time, as when it is left. Then the steps end where they wait, and hold nothing. */
  private within<T>(steps: Steps<T, PartWait>, until: number): Promise<T | undefined> {
    const driven = drive(steps, {
      request: (part) => this.homes.request(part),
      isOver: () => performance.now() >= until,
    })
    if (until === Infinity) return driven
    return Promise.race([driven, pause(until - performance.now()).then(() => undefined)])
  }
}
