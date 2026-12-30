import { Answer, type RustCore } from "../../core.ts"
import { workerBuffers } from "../delivery/worker.ts"
import { type Homes, PartKeeper } from "./keeper.ts"
import { bringFromDisk, type DiskLoader } from "./needs.ts"
import { PartRows } from "./rows.ts"
import { type PartWait, pause, Run, type Steps } from "./steps.ts"

/** A part that could not be saved is tried again after this long, unless a program asks for a save before. */
const RETRY_MS = 5000

/** What a save has brought to the files' pages. */
export interface Saved {
  /** The number of the last sync that was asked for before it began. The disk's next save answers that one, and none after it. */
  readonly want: number
  /** Why some part could not be saved, or 0. */
  readonly errno: number
}

/**
 * The disk Worker's side of mapped files, for the loop of a volume. All of it happens in the loop's own turn: to make room it writes
 * changed pages, and the loop knows when the file may grow for that.
 */
export class DiskSweep {
  private readonly rows: PartRows
  private readonly keeper: PartKeeper<unknown>
  private readonly retryAt = new Map<number, number>()
  private mayWrite = true
  /** One that isn't through goes on with the next call. From the start again, one of a file larger than the cache would never end. */
  private saving: Run<Saved> | undefined
  /** The same for each part that nobody maps any more. */
  private readonly leaving = new Map<number, Run<number>>()

  constructor(
    core: RustCore,
    loader: DiskLoader,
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
  /** Something in a buffer isn't in its file's pages yet, so it is no change of the store either. Or a save isn't through. */
  get isDirty(): boolean {
    return this.isSaving || this.rows.unsaved().length > 0
  }
  /** The same, but what could not be saved counts only once it is time for the next try. A sync doesn't wait for that. */
  get isDue(): boolean {
    return this.isSaving || this.rows.unsaved().some((part) => this.isInTurn(part))
  }
  /** A save has begun and isn't through. */
  get isSaving(): boolean {
    return this.saving !== undefined
  }
  /** Nobody maps some part of a stored file any more. */
  get hasUnmapped(): boolean {
    return this.leaving.size > 0 || this.unmapped().length > 0
  }

  /**
   * Before each save of the disk. `want` is the number of the last sync, read before this. The files' pages have all then that was in the
   * buffers when this save began. `undefined` when it takes longer than `limitMs`: then nobody may hear yet that something is saved. The
   * next call goes on with it, and answers with the `want` that it began with.
   */
  async save(want: number, limitMs = Infinity): Promise<Saved | undefined> {
    const run = this.takeSave(want)
    return this.keep(run, await run.within(limitMs))
  }

  /** The same where the loop may neither wait nor let the file grow. What finds no room goes on after the disk's save. */
  saveNow(want: number): Saved | undefined {
    const run = this.takeSave(want)
    this.mayWrite = false
    try {
      return this.keep(run, run.go())
    } finally {
      this.mayWrite = true
    }
  }

  /** Until a save that isn't through can go on, for `limitMs` at most. The page's messages arrive meanwhile. */
  async settle(limitMs: number): Promise<void> {
    await (this.saving?.settle(limitMs) ?? pause(0))
  }

  /** Saves and lets go what nobody maps. What takes longer than `limitMs` goes on in the next turn. */
  async sweep(limitMs: number): Promise<void> {
    const until = performance.now() + limitMs
    const parts = this.unmapped()
    // One that is mapped again or has gone would only keep its buffer in memory.
    for (const part of this.leaving.keys()) if (!parts.includes(part)) this.leaving.delete(part)
    for (const part of parts) if (!(await this.retire(part, until))) return
  }

  /** False when the time is over. */
  private async retire(part: number, until: number): Promise<boolean> {
    const run = this.leaving.get(part) ?? this.run(this.keeper.retire(part))
    this.leaving.delete(part)
    const errno = await run.within(until - performance.now())
    if (errno === undefined) {
      this.leaving.set(part, run)
      return false
    }
    this.note(part, errno)
    return true
  }

  /** Each part has its own stamp, from this begin or from later. */
  private *all(want: number): Steps<Saved, PartWait> {
    let errno: number = Answer.DONE
    for (const part of this.rows.unsaved()) {
      const saved = yield* this.keeper.save(part)
      this.note(part, saved)
      errno ||= Math.abs(saved)
    }
    return { want, errno }
  }
  /** Steps that have thrown are over, so nobody may find them again. */
  private takeSave(want: number): Run<Saved> {
    const run = this.saving ?? this.run(this.all(want))
    this.saving = undefined
    return run
  }
  private keep(run: Run<Saved>, saved: Saved | undefined): Saved | undefined {
    if (!saved) this.saving = run
    return saved
  }
  private run<T>(steps: Steps<T, PartWait>): Run<T> {
    return new Run(steps, (part) => this.homes.request(part))
  }

  private unmapped(): number[] {
    return this.rows
      .unmapped()
      .filter((part) => this.isInTurn(part) && this.rows.isInFirstVolume(part))
  }

  /** Whether it is time for its next try. */
  private isInTurn(part: number): boolean {
    return (this.retryAt.get(part) ?? 0) <= performance.now()
  }

  private note(part: number, errno: number): void {
    if (errno === Answer.DONE) return void this.retryAt.delete(part)
    if (this.isInTurn(part)) this.failed(new Error(`could not save mapped part ${part} (${errno})`))
    this.retryAt.set(part, performance.now() + RETRY_MS)
  }
}
