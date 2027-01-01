import { Answer, type RustCore } from "../../core.ts"
import { workerBuffers } from "../delivery/worker.ts"
import { Allowance } from "./allowance.ts"
import { FailedParts, RETRY_MS } from "./failed.ts"
import { type Homes, PartKeeper } from "./keeper.ts"
import { bringFromDisk, type DiskLoader } from "./needs.ts"
import { PartRows } from "../../tables/part-rows.ts"
import { pause } from "../delivery/mail.ts"
import { PartRuns, type PartWait, Run, type Steps } from "./steps.ts"

/**
 * Where a program or the last save of the page waits for a part that has failed, `RETRY_MS` would be too long: a page has 10 s for all,
 * and one that is left far less. But a save that waits for another part looks every 10 ms, and so often nobody may ask a full disk.
 */
const ASKED_RETRY_MS = 250

/** What a save has brought to the files' pages. */
export interface Saved {
  /** The number of the last sync that was asked for before it began. The disk's next save answers that one, and none after it. */
  readonly want: number
  /** Why some part could not be saved, or 0. */
  readonly errno: number
}

/** A save that has begun. It has all that was in the buffers then once each of its first parts is done. */
class Save {
  readonly runs: PartRuns
  private readonly first: Set<number>
  private errno: number = Answer.DONE

  constructor(
    private readonly want: number,
    parts: readonly number[],
    begin: (part: number) => Run<number>,
    note: (part: number, errno: number) => void,
  ) {
    this.first = new Set(parts)
    this.runs = new PartRuns(begin, (part, errno) => {
      note(part, errno)
      if (this.first.delete(part)) this.errno ||= Math.abs(errno)
    })
    this.runs.add(parts)
  }

  get isThrough(): boolean {
    return this.first.size === 0
  }
  get saved(): Saved | undefined {
    return this.isThrough ? { want: this.want, errno: this.errno } : undefined
  }
}

/**
 * The disk Worker's side of mapped files, for the loop of a volume. All of it happens in the loop's own turn: to make room it writes
 * changed pages, and the loop knows when the file may grow for that.
 */
export class DiskSweep {
  private readonly rows: PartRows
  private readonly keeper: PartKeeper<unknown>
  private readonly failures: FailedParts
  private readonly allowed = new Allowance()
  /** One that isn't through goes on with the next call. From the start again, one of a file larger than the cache would never end. */
  private saving: Save | undefined
  /** The same for each part that nobody maps any more. */
  private readonly leaving = new PartRuns(
    (part) => this.run(this.keeper.retire(part)),
    (part, errno) => this.note(part, errno),
  )

  constructor(
    core: RustCore,
    private readonly loader: DiskLoader,
    private readonly homes: Homes = workerBuffers(core),
    private readonly failed: (error: unknown) => void = console.error,
  ) {
    this.rows = new PartRows(core.modules.tables.buffer, core.around.at)
    this.failures = new FailedParts(this.rows)
    const limited = this.allowed.limit(core)
    this.keeper = new PartKeeper({
      core: () => limited,
      rows: this.rows,
      homes,
      needs: () => bringFromDisk(core, loader, this.allowed),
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
    return this.isSaving || this.rows.unsaved().some((part) => this.failures.isInTurn(part))
  }
  /** A save has begun and isn't through. */
  get isSaving(): boolean {
    return this.saving !== undefined
  }
  /** Nobody maps some part of a stored file any more. */
  get hasUnmapped(): boolean {
    return !this.leaving.isEmpty || this.unmapped().length > 0
  }

  /**
   * Before each save of the disk. `want` is the number of the last sync, read before this. The files' pages have all then that was in the
   * buffers when this save began. `undefined` when it takes longer than `limitMs`: then nobody may hear yet that something is saved. The
   * next call goes on with it, and answers with the `want` that it began with.
   */
  async save(want: number, limitMs = Infinity): Promise<Saved | undefined> {
    const save = this.takeSave(want, RETRY_MS)
    this.allowed.begin()
    await save.runs.within(limitMs, () => save.isThrough)
    return this.keep(save)
  }

  /**
   * The same where the loop may neither wait nor let the file grow. What finds no room goes on after the disk's save. It is only for a
   * sync and for the last save, so what has failed gets its next try soon. In the last save the disk also says for how much it
   * has places.
   */
  saveNow(want: number, isLast = false): Saved | undefined {
    const places = isLast ? this.loader.placesForMapped() : Infinity
    const save = this.takeSave(want, ASKED_RETRY_MS)
    this.allowed.during(places, () => save.runs.go())
    return this.keep(save)
  }

  /** Until a save that isn't through can go on, for `limitMs` at most. The page's messages arrive meanwhile. */
  async settle(limitMs: number): Promise<void> {
    await (this.saving?.runs.settle(limitMs) ?? pause(0))
  }

  /** Saves and lets go what nobody maps. What takes longer than `limitMs` goes on in the next turn. */
  async sweep(limitMs: number): Promise<void> {
    const parts = this.unmapped()
    // One that is mapped again or has gone would only keep its buffer in memory.
    this.leaving.keep(parts)
    this.leaving.add(parts)
    this.allowed.begin()
    await this.leaving.within(limitMs, () => this.leaving.isEmpty)
  }

  /**
   * A part can be held for good, by a Worker that has ended. So a save that waits for one also takes what others got since it began,
   * and after `retryMs` what has failed since then, but it is through without that. Steps that have thrown are over, so nobody may
   * find them again.
   */
  private takeSave(want: number, retryMs: number): Save {
    const save = this.saving ?? this.begin(want)
    this.saving = undefined
    save.runs.add(this.rows.unsaved().filter((part) => this.failures.isInTurn(part, retryMs)))
    return save
  }
  private begin(want: number): Save {
    return new Save(
      want,
      this.rows.unsaved(),
      (part) => this.run(this.keeper.save(part)),
      (part, errno) => this.note(part, errno),
    )
  }
  private keep(save: Save): Saved | undefined {
    if (!save.isThrough) this.saving = save
    return save.saved
  }
  private run(steps: Steps<number, PartWait>): Run<number> {
    return new Run(steps, (part) => this.homes.request(part))
  }

  private unmapped(): number[] {
    return this.rows
      .unmapped()
      .filter((part) => this.failures.isInTurn(part) && this.rows.isInFirstVolume(part))
  }

  private note(part: number, errno: number): void {
    if (errno === Answer.DONE) return this.failures.forget(part)
    if (this.failures.isInTurn(part))
      this.failed(new Error(`could not save mapped part ${part} (${errno})`))
    this.failures.note(part)
  }
}
